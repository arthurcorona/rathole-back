-- Fórum: tópicos criados por usuários, votos e denúncias.
-- Os comentários do fórum ficam na tabela `comments`, que ganha `forum_thread_id`:
-- cada comentário pertence a um post do blog OU a um tópico do fórum, nunca aos dois.
--
-- Aplicar com: npm run db:sql -- drizzle/0004_forum.sql
-- (não usar `drizzle-kit push`: ele derrubaria posts.search_vector, que não está no schema.ts)
--
-- No Supabase, tabela nova no schema public nasce com GRANT ALL para anon:
-- o RLS sem policies no fim deste arquivo fecha as três para a Data API.

CREATE TABLE IF NOT EXISTS "forum_threads" (
  "id"               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "slug"             text NOT NULL,
  "title"            text NOT NULL,
  "content"          text NOT NULL,
  "category"         text NOT NULL,
  "author_id"        uuid NOT NULL REFERENCES "users"("id"),
  -- pending: na fila de aprovação | published: no ar | rejected: recusado pela moderação
  "status"           text NOT NULL DEFAULT 'pending',
  "rejection_reason" text,
  "pinned"           boolean NOT NULL DEFAULT false,
  "locked"           boolean NOT NULL DEFAULT false,  -- trancado: ninguém comenta
  "upvotes_count"    integer NOT NULL DEFAULT 0,
  "last_activity_at" timestamptz NOT NULL DEFAULT now(),  -- publicação ou último comentário aprovado
  "approved_at"      timestamptz,
  "created_at"       timestamptz NOT NULL DEFAULT now(),
  "updated_at"       timestamptz NOT NULL DEFAULT now(),
  "deleted_at"       timestamptz,
  CONSTRAINT "forum_threads_slug_unique" UNIQUE ("slug"),
  CONSTRAINT "forum_threads_status_chk"  CHECK ("status" IN ('pending', 'published', 'rejected'))
);

CREATE INDEX IF NOT EXISTS "forum_threads_status_activity_idx" ON "forum_threads" ("status", "last_activity_at" DESC);
CREATE INDEX IF NOT EXISTS "forum_threads_author_idx"          ON "forum_threads" ("author_id");

-- Um voto por pessoa por tópico (a chave primária garante).
CREATE TABLE IF NOT EXISTS "forum_votes" (
  "thread_id"  uuid NOT NULL REFERENCES "forum_threads"("id") ON DELETE CASCADE,
  "user_id"    uuid NOT NULL REFERENCES "users"("id"),
  "created_at" timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY ("thread_id", "user_id")
);

-- Comentários do fórum.
ALTER TABLE "comments" ADD COLUMN IF NOT EXISTS "forum_thread_id" uuid REFERENCES "forum_threads"("id") ON DELETE CASCADE;
ALTER TABLE "comments" ALTER COLUMN "post_id" DROP NOT NULL;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'comments_target_chk') THEN
    ALTER TABLE "comments" ADD CONSTRAINT "comments_target_chk" CHECK (num_nonnulls("post_id", "forum_thread_id") = 1);
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS "comments_forum_thread_idx" ON "comments" ("forum_thread_id") WHERE "forum_thread_id" IS NOT NULL;

-- Denúncias: de um tópico OU de um comentário do fórum.
CREATE TABLE IF NOT EXISTS "forum_reports" (
  "id"          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "thread_id"   uuid REFERENCES "forum_threads"("id") ON DELETE CASCADE,
  "comment_id"  uuid REFERENCES "comments"("id") ON DELETE CASCADE,
  "reporter_id" uuid NOT NULL REFERENCES "users"("id"),
  "reason"      text NOT NULL,
  "status"      text NOT NULL DEFAULT 'open',
  "created_at"  timestamptz NOT NULL DEFAULT now(),
  "resolved_at" timestamptz,
  CONSTRAINT "forum_reports_target_chk" CHECK (num_nonnulls("thread_id", "comment_id") = 1),
  CONSTRAINT "forum_reports_status_chk" CHECK ("status" IN ('open', 'resolved'))
);

-- A mesma pessoa não abre duas denúncias do mesmo item enquanto a primeira estiver aberta.
CREATE UNIQUE INDEX IF NOT EXISTS "forum_reports_open_unique"
  ON "forum_reports" ("reporter_id", COALESCE("thread_id", "comment_id"))
  WHERE "status" = 'open';

ALTER TABLE public.forum_threads ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.forum_votes   ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.forum_reports ENABLE ROW LEVEL SECURITY;
