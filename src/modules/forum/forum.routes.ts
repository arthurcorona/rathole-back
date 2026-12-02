import { FastifyInstance, FastifyRequest } from 'fastify';
import { randomBytes } from 'crypto';
import { db } from '../../db';
import { comments, forumReports, forumThreads, forumVotes, users } from '../../db/schema';
import { and, asc, desc, eq, inArray, isNull, sql, type SQL } from 'drizzle-orm';
import { slugify } from '../../utils/stringUtils';
import { sendForumReportEmail } from '../../core/mailer';
import { userRateLimit } from '../../core/rateLimit';
import {
  uuidParamSchema,
  slugParamSchema,
  forumListQuerySchema,
  forumThreadCreateSchema,
  forumThreadUpdateSchema,
  forumCommentCreateSchema,
  forumReportCreateSchema,
  forumRejectSchema,
  forumModerationPatchSchema,
  validate,
} from '../../core/validation';
import { FORUM_CATEGORIES, MAX_PENDING_PER_USER, PURGED_COMMENT_TEXT } from './forum.constants';
import { detectSensitive, describeSensitive } from './sensitive';

// Regras do fórum:
//  - ler: qualquer visitante (só tópicos publicados)
//  - abrir tópico: conta com email confirmado (o login já exige). Admin e membro ativo
//    publicam direto; usuário comum cai na fila de aprovação.
//  - editar: admin edita qualquer um; membro edita os seus; usuário comum só edita
//    enquanto o tópico está pendente ou recusado (editar um recusado devolve para a fila).
//  - comentar: só logado, sem aprovação.
//  - filtro de dado sensível (./sensitive.ts): texto que parece ter CPF, cartão, email,
//    telefone ou credencial vai para a fila, mesmo vindo de membro. Admin não passa pelo filtro.

type Viewer = { id: string; role: 'admin' | 'reader'; name: string } | null;

/** Usuário logado, se houver. Rotas públicas não devolvem 401 por token vencido. */
async function viewerOf(request: FastifyRequest): Promise<Viewer> {
  try {
    await request.jwtVerify();
    return request.user;
  } catch {
    return null;
  }
}

/** Membro ativo (member_until no futuro), lido do banco, não do token. */
async function memberActive(userId: string): Promise<boolean> {
  const u = await db.query.users.findFirst({
    where: eq(users.id, userId),
    columns: { member_until: true },
  });
  return !!u?.member_until && new Date(u.member_until) > new Date();
}

/**
 * O Drizzle embrulha o erro do Postgres (DrizzleQueryError) e põe o original em `cause`.
 * O código (23505 etc.) fica lá, e a mensagem do Drizzle traz os parâmetros da query,
 * ou seja, o texto do usuário. No log do fórum vai só o erro do Postgres, sem os parâmetros,
 * para um CPF de um tópico recusado não acabar no log do Render.
 */
function pgError(err: unknown): { code?: string; message: string; constraint?: string } {
  const e = err as { cause?: any; code?: string; message?: string };
  const base = e?.cause ?? e;
  return { code: base?.code, message: String(base?.message ?? err), constraint: base?.constraint_name };
}

function makeSlug(title: string) {
  const base = slugify(title).slice(0, 60).replace(/-+$/, '') || 'topico';
  return `${base}-${randomBytes(3).toString('hex')}`;
}

const commentsCountSql = sql<number>`(
  select count(*)::int from ${comments}
  where ${comments.forum_thread_id} = ${forumThreads.id}
    and ${comments.deleted_at} is null
    and ${comments.is_approved} is not false
)`;

// Colunas da lista e da página do tópico (o texto completo só vai na página).
const threadColumns = {
  id: forumThreads.id,
  slug: forumThreads.slug,
  title: forumThreads.title,
  category: forumThreads.category,
  status: forumThreads.status,
  rejection_reason: forumThreads.rejection_reason,
  pinned: forumThreads.pinned,
  locked: forumThreads.locked,
  upvotes_count: forumThreads.upvotes_count,
  last_activity_at: forumThreads.last_activity_at,
  created_at: forumThreads.created_at,
  author_id: forumThreads.author_id,
  author: { username: users.username, avatar_url: users.avatar_url },
  comments_count: commentsCountSql,
};

export async function forumRoutes(app: FastifyInstance) {
  const limit = (max: number, timeWindow: string) => userRateLimit(app, max, timeWindow);

  // Vale só para as rotas do fórum (o plugin tem contexto próprio). O tratador padrão do
  // Fastify devolveria no 500 a mensagem do Drizzle, que traz a SQL e o texto do usuário.
  app.setErrorHandler((error: { statusCode?: number; message?: string }, request, reply) => {
    if (error.statusCode === 429) {
      return reply.status(429).send({ message: 'Muitas tentativas seguidas. Espere um pouco e tente de novo.' });
    }
    if (error.statusCode && error.statusCode < 500) {
      return reply.status(error.statusCode).send({ message: error.message });
    }
    request.log.error({ err: pgError(error) }, 'forum route failed');
    return reply.status(500).send({ message: 'Erro interno no fórum' });
  });

  async function votedSet(viewer: Viewer, threadIds: string[]) {
    if (!viewer || threadIds.length === 0) return new Set<string>();
    const rows = await db
      .select({ thread_id: forumVotes.thread_id })
      .from(forumVotes)
      .where(and(eq(forumVotes.user_id, viewer.id), inArray(forumVotes.thread_id, threadIds)));
    return new Set(rows.map((r) => r.thread_id));
  }

  // GET /forum/meta — categorias e limite de pendentes (o fórum é só texto: não há imagem)
  app.get('/meta', async () => ({
    categories: FORUM_CATEGORIES,
    max_pending_per_user: MAX_PENDING_PER_USER,
  }));

  // GET /forum/threads?category=&sort=recent|top&mine=1&page=&limit=
  app.get('/threads', async (request, reply) => {
    const q = validate(forumListQuerySchema, request.query, reply);
    if (!q) return;

    const viewer = await viewerOf(request);
    const mine = !!q.mine;
    if (mine && !viewer) return reply.status(401).send({ message: 'Entre para ver seus tópicos' });

    const conds: SQL[] = [isNull(forumThreads.deleted_at)];
    if (mine) conds.push(eq(forumThreads.author_id, viewer!.id));
    else conds.push(eq(forumThreads.status, 'published'));
    if (q.category) conds.push(eq(forumThreads.category, q.category));
    const where = and(...conds);

    const orderBy = mine
      ? [desc(forumThreads.created_at)]
      : q.sort === 'top'
        ? [desc(forumThreads.upvotes_count), desc(forumThreads.last_activity_at)]
        : [desc(forumThreads.pinned), desc(forumThreads.last_activity_at)];

    const [items, [{ total }]] = await Promise.all([
      db
        .select({ ...threadColumns, excerpt: sql<string>`left(${forumThreads.content}, 400)` })
        .from(forumThreads)
        .innerJoin(users, eq(users.id, forumThreads.author_id))
        .where(where)
        .orderBy(...orderBy)
        .limit(q.limit)
        .offset((q.page - 1) * q.limit),
      db.select({ total: sql<number>`count(*)::int` }).from(forumThreads).where(where),
    ]);

    const voted = await votedSet(viewer, items.map((t) => t.id));
    return {
      items: items.map((t) => ({ ...t, has_voted: voted.has(t.id) })),
      total,
      page: q.page,
      limit: q.limit,
    };
  });

  // GET /forum/threads/:slug — publicado para todos; pendente/recusado só para autor e admin
  app.get('/threads/:slug', async (request, reply) => {
    const params = validate(slugParamSchema, request.params, reply);
    if (!params) return;

    const viewer = await viewerOf(request);
    const [thread] = await db
      .select({
        ...threadColumns,
        content: forumThreads.content,
        approved_at: forumThreads.approved_at,
        updated_at: forumThreads.updated_at,
      })
      .from(forumThreads)
      .innerJoin(users, eq(users.id, forumThreads.author_id))
      .where(and(eq(forumThreads.slug, params.slug), isNull(forumThreads.deleted_at)))
      .limit(1);

    const isAdmin = viewer?.role === 'admin';
    const isAuthor = !!viewer && viewer.id === thread?.author_id;
    if (!thread || (thread.status !== 'published' && !isAdmin && !isAuthor)) {
      return reply.status(404).send({ message: 'Tópico não encontrado' });
    }

    const member = isAuthor && !isAdmin ? await memberActive(viewer!.id) : false;
    const voted = await votedSet(viewer, [thread.id]);
    const offAir = thread.status !== 'published';

    return {
      ...thread,
      has_voted: voted.has(thread.id),
      is_author: isAuthor,
      can_edit: isAdmin || (isAuthor && (member || offAir)),
      // por que o tópico está fora do ar; só autor e admin chegam aqui com ele fora do ar
      sensitive: offAir ? describeSensitive(detectSensitive(thread.title, thread.content)) : [],
    };
  });

  // POST /forum/threads — abre um tópico
  app.post(
    '/threads',
    { onRequest: [app.authenticate], config: limit(10, '1 hour') },
    async (request, reply) => {
      const data = validate(forumThreadCreateSchema, request.body, reply);
      if (!data) return;

      const { id: userId, role } = request.user;
      const isAdmin = role === 'admin';
      const member = isAdmin || (await memberActive(userId));
      const sensitive = isAdmin ? [] : detectSensitive(data.title, data.content);

      try {
        if (!member) {
          const [{ pending }] = await db
            .select({ pending: sql<number>`count(*)::int` })
            .from(forumThreads)
            .where(
              and(
                eq(forumThreads.author_id, userId),
                eq(forumThreads.status, 'pending'),
                isNull(forumThreads.deleted_at),
              ),
            );
          if (pending >= MAX_PENDING_PER_USER) {
            return reply.status(429).send({
              message: `Você já tem ${pending} tópicos esperando aprovação. Espere a moderação antes de abrir outro.`,
            });
          }
        }

        const status: 'published' | 'pending' = member && sensitive.length === 0 ? 'published' : 'pending';
        const now = new Date();

        let created: { id: string; slug: string; status: string } | undefined;
        for (let attempt = 0; attempt < 3 && !created; attempt++) {
          try {
            [created] = await db
              .insert(forumThreads)
              .values({
                slug: makeSlug(data.title),
                title: data.title,
                content: data.content,
                category: data.category,
                author_id: userId,
                status,
                approved_at: status === 'published' ? now : null,
                last_activity_at: now,
              })
              .returning({ id: forumThreads.id, slug: forumThreads.slug, status: forumThreads.status });
          } catch (err: any) {
            if (pgError(err).code !== '23505') throw err; // 23505 = slug repetido: tenta outro sufixo
          }
        }
        if (!created) throw new Error('não foi possível gerar um slug livre');

        return reply.status(201).send({
          thread: created,
          sensitive: describeSensitive(sensitive),
          message:
            status === 'published'
              ? 'Tópico publicado'
              : sensitive.length > 0
                ? 'Tópico enviado para revisão: o texto parece ter dado sensível'
                : 'Tópico enviado para aprovação',
        });
      } catch (error) {
        request.log.error({ err: pgError(error) }, 'forum route failed');
        return reply.status(500).send({ message: 'Erro ao criar o tópico' });
      }
    },
  );

  // PUT /forum/threads/:id — edita título, texto ou categoria
  app.put('/threads/:id', { onRequest: [app.authenticate], config: limit(30, '1 hour') }, async (request, reply) => {
    const params = validate(uuidParamSchema, request.params, reply);
    if (!params) return;
    const data = validate(forumThreadUpdateSchema, request.body, reply);
    if (!data) return;

    const { id: userId, role } = request.user;
    const isAdmin = role === 'admin';

    try {
      const thread = await db.query.forumThreads.findFirst({
        where: and(eq(forumThreads.id, params.id), isNull(forumThreads.deleted_at)),
      });
      if (!thread) return reply.status(404).send({ message: 'Tópico não encontrado' });

      const isAuthor = thread.author_id === userId;
      if (!isAdmin && !isAuthor) {
        return reply.status(403).send({ message: 'Você só pode editar seus próprios tópicos' });
      }

      const next = {
        title: data.title ?? thread.title,
        content: data.content ?? thread.content,
        category: data.category ?? thread.category,
      };
      const sensitive = isAdmin ? [] : detectSensitive(next.title, next.content);

      // Admin edita sem mudar o status (serve para tirar um dado e depois aprovar).
      let status = thread.status;
      if (!isAdmin) {
        const member = await memberActive(userId);
        if (!member && thread.status === 'published') {
          return reply.status(403).send({
            message: 'Tópico já aprovado: depois de publicado, só membros editam. Você ainda pode apagá-lo.',
          });
        }
        // Recusado sempre volta para a fila, para a edição não passar por cima da moderação.
        status = member && sensitive.length === 0 && thread.status !== 'rejected' ? 'published' : 'pending';
      }

      const now = new Date();
      const becamePublished = status === 'published' && thread.status !== 'published';
      await db
        .update(forumThreads)
        .set({
          ...next,
          status,
          rejection_reason: status === 'rejected' ? thread.rejection_reason : null,
          updated_at: now,
          ...(becamePublished ? { approved_at: thread.approved_at ?? now, last_activity_at: now } : {}),
        })
        .where(eq(forumThreads.id, thread.id));

      return reply.send({
        status,
        sensitive: describeSensitive(sensitive),
        message:
          status === 'published'
            ? 'Tópico atualizado'
            : status === 'rejected'
              ? 'Tópico atualizado (continua recusado)'
              : sensitive.length > 0
                ? 'Tópico enviado para revisão: o texto parece ter dado sensível'
                : 'Tópico enviado para aprovação',
      });
    } catch (error) {
      request.log.error({ err: pgError(error) }, 'forum route failed');
      return reply.status(500).send({ message: 'Erro ao atualizar o tópico' });
    }
  });

  // DELETE /forum/threads/:id — apaga (soft) o próprio tópico; admin apaga qualquer um
  app.delete('/threads/:id', { onRequest: [app.authenticate] }, async (request, reply) => {
    const params = validate(uuidParamSchema, request.params, reply);
    if (!params) return;

    try {
      const thread = await db.query.forumThreads.findFirst({
        where: and(eq(forumThreads.id, params.id), isNull(forumThreads.deleted_at)),
        columns: { id: true, author_id: true },
      });
      if (!thread) return reply.status(404).send({ message: 'Tópico não encontrado' });
      if (request.user.role !== 'admin' && thread.author_id !== request.user.id) {
        return reply.status(403).send({ message: 'Você só pode apagar seus próprios tópicos' });
      }

      await db.update(forumThreads).set({ deleted_at: new Date() }).where(eq(forumThreads.id, thread.id));
      return reply.send({ message: 'Tópico apagado' });
    } catch (error) {
      request.log.error({ err: pgError(error) }, 'forum route failed');
      return reply.status(500).send({ message: 'Erro ao apagar o tópico' });
    }
  });

  // POST /forum/threads/:id/vote e DELETE /forum/threads/:id/vote — um voto por pessoa
  async function publishedThread(id: string) {
    return db.query.forumThreads.findFirst({
      where: and(eq(forumThreads.id, id), eq(forumThreads.status, 'published'), isNull(forumThreads.deleted_at)),
      columns: { id: true, locked: true },
    });
  }

  app.post('/threads/:id/vote', { onRequest: [app.authenticate] }, async (request, reply) => {
    const params = validate(uuidParamSchema, request.params, reply);
    if (!params) return;

    try {
      if (!(await publishedThread(params.id))) return reply.status(404).send({ message: 'Tópico não encontrado' });
      const upvotes = await db.transaction(async (tx) => {
        const inserted = await tx
          .insert(forumVotes)
          .values({ thread_id: params.id, user_id: request.user.id })
          .onConflictDoNothing()
          .returning({ thread_id: forumVotes.thread_id });
        const [t] = await tx
          .update(forumThreads)
          .set({ upvotes_count: sql`${forumThreads.upvotes_count} + ${inserted.length}` })
          .where(eq(forumThreads.id, params.id))
          .returning({ upvotes_count: forumThreads.upvotes_count });
        return t.upvotes_count;
      });
      return reply.send({ upvotes_count: upvotes, has_voted: true });
    } catch (error) {
      request.log.error({ err: pgError(error) }, 'forum route failed');
      return reply.status(500).send({ message: 'Erro ao votar' });
    }
  });

  app.delete('/threads/:id/vote', { onRequest: [app.authenticate] }, async (request, reply) => {
    const params = validate(uuidParamSchema, request.params, reply);
    if (!params) return;

    try {
      const upvotes = await db.transaction(async (tx) => {
        const deleted = await tx
          .delete(forumVotes)
          .where(and(eq(forumVotes.thread_id, params.id), eq(forumVotes.user_id, request.user.id)))
          .returning({ thread_id: forumVotes.thread_id });
        const [t] = await tx
          .update(forumThreads)
          .set({ upvotes_count: sql`greatest(${forumThreads.upvotes_count} - ${deleted.length}, 0)` })
          .where(eq(forumThreads.id, params.id))
          .returning({ upvotes_count: forumThreads.upvotes_count });
        return t?.upvotes_count ?? 0;
      });
      return reply.send({ upvotes_count: upvotes, has_voted: false });
    } catch (error) {
      request.log.error({ err: pgError(error) }, 'forum route failed');
      return reply.status(500).send({ message: 'Erro ao remover o voto' });
    }
  });

  // GET /forum/threads/:id/comments — em ordem de conversa (mais antigo primeiro)
  app.get('/threads/:id/comments', async (request, reply) => {
    const params = validate(uuidParamSchema, request.params, reply);
    if (!params) return;

    const viewer = await viewerOf(request);
    const isAdmin = viewer?.role === 'admin';
    const thread = await db.query.forumThreads.findFirst({
      where: and(eq(forumThreads.id, params.id), isNull(forumThreads.deleted_at)),
      columns: { id: true, status: true, author_id: true },
    });
    if (!thread || (thread.status !== 'published' && !isAdmin && viewer?.id !== thread.author_id)) {
      return reply.status(404).send({ message: 'Tópico não encontrado' });
    }

    const rows = await db.query.comments.findMany({
      where: eq(comments.forum_thread_id, thread.id),
      orderBy: asc(comments.created_at),
      columns: { id: true, content: true, parent_id: true, user_id: true, is_approved: true, created_at: true, deleted_at: true },
      with: { user: { columns: { username: true, avatar_url: true } } },
    });

    // Visível: não apagado e aprovado; o comentário em revisão só aparece para o autor e o admin.
    const isVisible = (c: (typeof rows)[number]) =>
      !c.deleted_at && (c.is_approved !== false || isAdmin || (!!viewer && c.user_id === viewer.id));
    const byId = new Map(rows.map((c) => [c.id, c]));
    const visible = new Set(rows.filter(isVisible).map((c) => c.id));

    // Comentário apagado que ainda tem resposta visível vira "removido", para a conversa não quebrar.
    const keep = new Set(visible);
    for (const id of visible) {
      let parentId = byId.get(id)?.parent_id;
      while (parentId && !keep.has(parentId) && byId.has(parentId)) {
        keep.add(parentId);
        parentId = byId.get(parentId)!.parent_id;
      }
    }

    return rows
      .filter((c) => keep.has(c.id))
      .map((c) =>
        visible.has(c.id)
          ? {
              id: c.id,
              content: c.content,
              parent_id: c.parent_id,
              user_id: c.user_id,
              user: c.user,
              created_at: c.created_at,
              pending: c.is_approved === false,
            }
          : { id: c.id, content: '', parent_id: c.parent_id, user_id: null, user: null, created_at: c.created_at, removed: true },
      );
  });

  // POST /forum/threads/:id/comments — só logado; entra direto, a não ser que o filtro segure
  app.post(
    '/threads/:id/comments',
    { onRequest: [app.authenticate], config: limit(30, '10 minutes') },
    async (request, reply) => {
      const params = validate(uuidParamSchema, request.params, reply);
      if (!params) return;
      const data = validate(forumCommentCreateSchema, request.body, reply);
      if (!data) return;

      const { id: userId, role } = request.user;
      const isAdmin = role === 'admin';

      try {
        const thread = await publishedThread(params.id);
        if (!thread) return reply.status(404).send({ message: 'Tópico não encontrado' });
        if (thread.locked && !isAdmin) {
          return reply.status(403).send({ message: 'Tópico trancado: não aceita comentários novos' });
        }

        if (data.parent_id) {
          const parent = await db.query.comments.findFirst({
            where: and(
              eq(comments.id, data.parent_id),
              eq(comments.forum_thread_id, thread.id),
              isNull(comments.deleted_at),
            ),
            columns: { is_approved: true, user_id: true },
          });
          if (!parent || (parent.is_approved === false && !isAdmin && parent.user_id !== userId)) {
            return reply.status(400).send({ message: 'O comentário que você respondeu não existe mais' });
          }
        }

        const sensitive = isAdmin ? [] : detectSensitive(data.content);
        const approved = sensitive.length === 0;

        await db.transaction(async (tx) => {
          await tx.insert(comments).values({
            content: data.content,
            forum_thread_id: thread.id,
            parent_id: data.parent_id ?? null,
            user_id: userId,
            is_approved: approved,
          });
          if (approved) {
            await tx.update(forumThreads).set({ last_activity_at: new Date() }).where(eq(forumThreads.id, thread.id));
          }
        });

        return reply.status(201).send({
          pending: !approved,
          sensitive: describeSensitive(sensitive),
          message: approved ? 'Comentário publicado' : 'Comentário enviado para revisão: parece ter dado sensível',
        });
      } catch (error) {
        request.log.error({ err: pgError(error) }, 'forum route failed');
        return reply.status(500).send({ message: 'Erro ao comentar' });
      }
    },
  );

  // POST /forum/reports — denuncia um tópico ou comentário; avisa os admins por email
  app.post('/reports', { onRequest: [app.authenticate], config: limit(10, '1 hour') }, async (request, reply) => {
    const data = validate(forumReportCreateSchema, request.body, reply);
    if (!data) return;

    try {
      let thread: { id: string; slug: string; title: string } | undefined;
      if (data.thread_id) {
        thread = await db.query.forumThreads.findFirst({
          where: and(eq(forumThreads.id, data.thread_id), isNull(forumThreads.deleted_at)),
          columns: { id: true, slug: true, title: true },
        });
      } else {
        const comment = await db.query.comments.findFirst({
          where: and(eq(comments.id, data.comment_id!), isNull(comments.deleted_at)),
          columns: { id: true },
          with: { thread: { columns: { id: true, slug: true, title: true, deleted_at: true } } },
        });
        if (comment?.thread && !comment.thread.deleted_at) thread = comment.thread;
      }
      if (!thread) return reply.status(404).send({ message: 'Não encontrado' });

      try {
        await db.insert(forumReports).values({
          thread_id: data.thread_id ?? null,
          comment_id: data.comment_id ?? null,
          reporter_id: request.user.id,
          reason: data.reason,
        });
      } catch (err: any) {
        if (pgError(err).code === '23505') {
          return reply.send({ message: 'Você já denunciou isso. A moderação vai olhar.' });
        }
        throw err;
      }

      // Avisa sem segurar a resposta. Falha de email não desfaz a denúncia: ela fica no painel.
      const target = thread;
      void (async () => {
        const admins = await db.query.users.findMany({ where: eq(users.role, 'admin'), columns: { email: true } });
        await sendForumReportEmail(
          admins.map((a) => a.email),
          {
            kind: data.thread_id ? 'tópico' : 'comentário',
            threadTitle: target.title,
            threadSlug: target.slug,
            reason: data.reason,
            reporter: request.user.name,
          },
        );
      })().catch((err) => request.log.error({ err }, 'failed to send forum report email'));

      return reply.status(201).send({ message: 'Denúncia enviada. Obrigado por avisar.' });
    } catch (error) {
      request.log.error({ err: pgError(error) }, 'forum route failed');
      return reply.status(500).send({ message: 'Erro ao enviar a denúncia' });
    }
  });

  // ---------- moderação (admin) ----------

  // GET /forum/admin/queue — tópicos e comentários em revisão, denúncias abertas
  app.get('/admin/queue', { onRequest: [app.requireAdmin] }, async () => {
    const [threads, pendingComments, reports] = await Promise.all([
      db
        .select({
          id: forumThreads.id,
          slug: forumThreads.slug,
          title: forumThreads.title,
          content: forumThreads.content,
          category: forumThreads.category,
          created_at: forumThreads.created_at,
          updated_at: forumThreads.updated_at,
          author: { username: users.username, member_until: users.member_until },
        })
        .from(forumThreads)
        .innerJoin(users, eq(users.id, forumThreads.author_id))
        .where(and(eq(forumThreads.status, 'pending'), isNull(forumThreads.deleted_at)))
        .orderBy(asc(forumThreads.created_at))
        .limit(100),
      db
        .select({
          id: comments.id,
          content: comments.content,
          created_at: comments.created_at,
          author: { username: users.username },
          thread: { id: forumThreads.id, slug: forumThreads.slug, title: forumThreads.title },
        })
        .from(comments)
        .innerJoin(forumThreads, eq(forumThreads.id, comments.forum_thread_id))
        .leftJoin(users, eq(users.id, comments.user_id))
        .where(and(eq(comments.is_approved, false), isNull(comments.deleted_at), isNull(forumThreads.deleted_at)))
        .orderBy(asc(comments.created_at))
        .limit(100),
      db.query.forumReports.findMany({
        where: eq(forumReports.status, 'open'),
        orderBy: asc(forumReports.created_at),
        limit: 100,
        with: {
          reporter: { columns: { username: true } },
          thread: { columns: { id: true, slug: true, title: true, deleted_at: true } },
          comment: {
            columns: { id: true, content: true, deleted_at: true },
            with: {
              user: { columns: { username: true } },
              thread: { columns: { id: true, slug: true, title: true } },
            },
          },
        },
      }),
    ]);

    const now = new Date();
    return {
      threads: threads.map((t) => ({
        ...t,
        author: {
          username: t.author.username,
          is_member: !!t.author.member_until && new Date(t.author.member_until) > now,
        },
        sensitive: describeSensitive(detectSensitive(t.title, t.content)),
      })),
      comments: pendingComments.map((c) => ({ ...c, sensitive: describeSensitive(detectSensitive(c.content)) })),
      reports: reports.map((r) => ({
        id: r.id,
        reason: r.reason,
        created_at: r.created_at,
        reporter: r.reporter?.username ?? null,
        kind: r.thread_id ? ('thread' as const) : ('comment' as const),
        thread: r.thread
          ? { id: r.thread.id, slug: r.thread.slug, title: r.thread.title, deleted: !!r.thread.deleted_at }
          : r.comment?.thread ?? null,
        comment: r.comment
          ? {
              id: r.comment.id,
              content: r.comment.content.slice(0, 1000),
              author: r.comment.user?.username ?? null,
              deleted: !!r.comment.deleted_at,
            }
          : null,
      })),
    };
  });

  app.post('/admin/threads/:id/approve', { onRequest: [app.requireAdmin] }, async (request, reply) => {
    const params = validate(uuidParamSchema, request.params, reply);
    if (!params) return;
    const now = new Date();
    const updated = await db
      .update(forumThreads)
      .set({
        status: 'published',
        rejection_reason: null,
        approved_at: sql`coalesce(${forumThreads.approved_at}, now())`,
        last_activity_at: now,
      })
      .where(and(eq(forumThreads.id, params.id), isNull(forumThreads.deleted_at)))
      .returning({ id: forumThreads.id });
    if (updated.length === 0) return reply.status(404).send({ message: 'Tópico não encontrado' });
    return reply.send({ message: 'Tópico aprovado' });
  });

  app.post('/admin/threads/:id/reject', { onRequest: [app.requireAdmin] }, async (request, reply) => {
    const params = validate(uuidParamSchema, request.params, reply);
    if (!params) return;
    const data = validate(forumRejectSchema, request.body ?? {}, reply);
    if (!data) return;
    const updated = await db
      .update(forumThreads)
      .set({ status: 'rejected', rejection_reason: data.reason || null })
      .where(and(eq(forumThreads.id, params.id), isNull(forumThreads.deleted_at)))
      .returning({ id: forumThreads.id });
    if (updated.length === 0) return reply.status(404).send({ message: 'Tópico não encontrado' });
    return reply.send({ message: 'Tópico recusado' });
  });

  // PATCH /forum/admin/threads/:id — fixar no topo / trancar comentários
  app.patch('/admin/threads/:id', { onRequest: [app.requireAdmin] }, async (request, reply) => {
    const params = validate(uuidParamSchema, request.params, reply);
    if (!params) return;
    const data = validate(forumModerationPatchSchema, request.body, reply);
    if (!data) return;
    const updated = await db
      .update(forumThreads)
      .set(data)
      .where(and(eq(forumThreads.id, params.id), isNull(forumThreads.deleted_at)))
      .returning({ id: forumThreads.id, pinned: forumThreads.pinned, locked: forumThreads.locked });
    if (updated.length === 0) return reply.status(404).send({ message: 'Tópico não encontrado' });
    return reply.send(updated[0]);
  });

  // DELETE /forum/admin/threads/:id/purge — apaga de vez: tópico, comentários, votos e denúncias.
  // Para vazamento de dado pessoal; o "apagar" comum só esconde.
  app.delete('/admin/threads/:id/purge', { onRequest: [app.requireAdmin] }, async (request, reply) => {
    const params = validate(uuidParamSchema, request.params, reply);
    if (!params) return;
    const deleted = await db
      .delete(forumThreads)
      .where(eq(forumThreads.id, params.id))
      .returning({ id: forumThreads.id });
    if (deleted.length === 0) return reply.status(404).send({ message: 'Tópico não encontrado' });
    request.log.info({ thread: params.id }, 'forum thread purged');
    return reply.send({ message: 'Tópico apagado de vez' });
  });

  app.post('/admin/comments/:id/approve', { onRequest: [app.requireAdmin] }, async (request, reply) => {
    const params = validate(uuidParamSchema, request.params, reply);
    if (!params) return;
    const [comment] = await db
      .update(comments)
      .set({ is_approved: true })
      .where(and(eq(comments.id, params.id), isNull(comments.deleted_at), sql`${comments.forum_thread_id} is not null`))
      .returning({ thread_id: comments.forum_thread_id });
    if (!comment) return reply.status(404).send({ message: 'Comentário não encontrado' });
    await db.update(forumThreads).set({ last_activity_at: new Date() }).where(eq(forumThreads.id, comment.thread_id!));
    return reply.send({ message: 'Comentário aprovado' });
  });

  // DELETE /forum/admin/comments/:id/purge — apaga o texto de vez. A linha fica (sem conteúdo)
  // para as respostas não sumirem; as denúncias dele são encerradas.
  app.delete('/admin/comments/:id/purge', { onRequest: [app.requireAdmin] }, async (request, reply) => {
    const params = validate(uuidParamSchema, request.params, reply);
    if (!params) return;
    const purged = await db.transaction(async (tx) => {
      const rows = await tx
        .update(comments)
        .set({ content: PURGED_COMMENT_TEXT, deleted_at: sql`coalesce(${comments.deleted_at}, now())` })
        .where(and(eq(comments.id, params.id), sql`${comments.forum_thread_id} is not null`))
        .returning({ id: comments.id });
      if (rows.length > 0) {
        await tx
          .update(forumReports)
          .set({ status: 'resolved', resolved_at: new Date() })
          .where(and(eq(forumReports.comment_id, params.id), eq(forumReports.status, 'open')));
      }
      return rows.length > 0;
    });
    if (!purged) return reply.status(404).send({ message: 'Comentário não encontrado' });
    request.log.info({ comment: params.id }, 'forum comment purged');
    return reply.send({ message: 'Comentário apagado de vez' });
  });

  app.post('/admin/reports/:id/resolve', { onRequest: [app.requireAdmin] }, async (request, reply) => {
    const params = validate(uuidParamSchema, request.params, reply);
    if (!params) return;
    const updated = await db
      .update(forumReports)
      .set({ status: 'resolved', resolved_at: new Date() })
      .where(and(eq(forumReports.id, params.id), eq(forumReports.status, 'open')))
      .returning({ id: forumReports.id });
    if (updated.length === 0) return reply.status(404).send({ message: 'Denúncia não encontrada' });
    return reply.send({ message: 'Denúncia encerrada' });
  });
}
