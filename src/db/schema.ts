import { pgTable, text, timestamp, boolean, uuid, integer, jsonb, primaryKey, unique, index } from 'drizzle-orm/pg-core';
import { relations } from 'drizzle-orm';

// tables

export const users = pgTable('users', {
  id: uuid('id').defaultRandom().primaryKey(),
  username: text('username').notNull().unique(),
  email: text('email').notNull().unique(),
  password_hash: text('password_hash').notNull(),
  role: text('role', { enum: ['admin', 'reader'] }).default('reader'),
  avatar_url: text('avatar_url'),
  email_verified: boolean('email_verified').notNull().default(false),
  member_until: timestamp('member_until', { withTimezone: true }),
  created_at: timestamp('created_at').defaultNow(),
});

export const posts = pgTable('posts', {
  id: uuid('id').defaultRandom().primaryKey(),
  title: text('title').notNull(),
  slug: text('slug').notNull().unique(),
  content: text('content'),
  excerpt: text('excerpt'),
  cover_image: text('cover_image'),
  status: text('status', { enum: ['draft', 'published','deleted'] }).default('draft'),
  visibility: text('visibility', { enum: ['public', 'members'] }).notNull().default('public'),
  author_id: uuid('author_id').references(() => users.id).notNull(),
  upvotes_count: integer('upvotes_count').default(0),
  created_at: timestamp('created_at').defaultNow(),
  updated_at: timestamp('updated_at').defaultNow(),
  deleted_at: timestamp('deleted_at')
});

export const postVotes = pgTable('post_votes', {
  id: uuid('id').defaultRandom().primaryKey(),
  post_id: uuid('post_id').references(() => posts.id).notNull(),
  user_id: uuid('user_id').references(() => users.id).notNull(),
}, (t) => ({
  uniqueVote: unique().on(t.post_id, t.user_id),
}));

export const tags = pgTable('tags', {
  id: uuid('id').defaultRandom().primaryKey(),
  name: text('name').notNull(),
  slug: text('slug').notNull().unique(),
});

// Tabela Pivô (Muitos-para-Muitos)
export const postTags = pgTable('post_tags', {
  post_id: uuid('post_id').references(() => posts.id).notNull(),
  tag_id: uuid('tag_id').references(() => tags.id).notNull(),
}, (t) => ({
  pk: primaryKey(t.post_id, t.tag_id),
}));

// Comentário de um post do blog (post_id) OU de um tópico do fórum (forum_thread_id).
// O banco garante que só um dos dois vem preenchido (comments_target_chk, drizzle/0004_forum.sql).
export const comments = pgTable('comments', {
  id: uuid('id').defaultRandom().primaryKey(),
  content: text('content').notNull(),
  post_id: uuid('post_id').references(() => posts.id),
  forum_thread_id: uuid('forum_thread_id').references(() => forumThreads.id, { onDelete: 'cascade' }),
  user_id: uuid('user_id').references(() => users.id), // Pode ser nulo (anon)
  guest_name: text('guest_name'), // anon
  parent_id: uuid('parent_id'), // (threads)
  is_approved: boolean('is_approved').default(true),
  created_at: timestamp('created_at').defaultNow(),
  deleted_at: timestamp('deleted_at'),
});

export const suggestions = pgTable('suggestions', {
  id: uuid('id').defaultRandom().primaryKey(),
  title: text('title').notNull(),
  description: text('description').notNull(),
  user_id: uuid('user_id').references(() => users.id).notNull(),
  status: text('status', { enum: ['pending', 'reviewed'] }).default('pending'),
  upvotes_count: integer('upvotes_count').default(0),
  created_at: timestamp('created_at').defaultNow(),
  deleted_at: timestamp('deleted_at'),
});

export const suggestionVotes = pgTable('suggestion_votes', {
  id: uuid('id').defaultRandom().primaryKey(),
  suggestion_id: uuid('suggestion_id').references(() => suggestions.id).notNull(),
  user_id: uuid('user_id').references(() => users.id).notNull(),
});

// Radar: notícias coletadas pelo serviço externo (Python/RPi) e curadas pelo admin.
// tier: members = edição diária (membros) | public = Dossiê semanal (todos)
export const radarItems = pgTable('radar_items', {
  id: uuid('id').defaultRandom().primaryKey(),
  title: text('title').notNull(),
  link: text('link').notNull().unique(), // chave de deduplicação
  source: text('source').notNull(),
  summary: text('summary'),
  score: integer('score').notNull().default(0),
  hits: jsonb('hits').$type<string[]>(), // termos que pontuaram
  published_at: timestamp('published_at', { withTimezone: true }),
  run_type: text('run_type', { enum: ['daily', 'weekly'] }).notNull(),
  tier: text('tier', { enum: ['members', 'public'] }).notNull(),
  status: text('status', { enum: ['pending', 'approved', 'rejected'] }).notNull().default('pending'),
  rank: integer('rank'), // posição no dossiê semanal; null fora dele
  approved_at: timestamp('approved_at', { withTimezone: true }),
  created_at: timestamp('created_at', { withTimezone: true }).defaultNow(),
}, (t) => ({
  statusTierApprovedIdx: index('radar_items_status_tier_approved_idx').on(t.status, t.tier, t.approved_at),
  statusCreatedIdx: index('radar_items_status_created_idx').on(t.status, t.created_at),
}));

// Fórum (SQL em drizzle/0004_forum.sql). Tópico de usuário comum nasce `pending`;
// de membro ou admin nasce `published`, a não ser que o filtro de dado sensível o segure.
export const forumThreads = pgTable('forum_threads', {
  id: uuid('id').defaultRandom().primaryKey(),
  slug: text('slug').notNull().unique(),
  title: text('title').notNull(),
  content: text('content').notNull(),
  category: text('category').notNull(),
  author_id: uuid('author_id').references(() => users.id).notNull(),
  status: text('status', { enum: ['pending', 'published', 'rejected'] }).notNull().default('pending'),
  rejection_reason: text('rejection_reason'),
  pinned: boolean('pinned').notNull().default(false),
  locked: boolean('locked').notNull().default(false),
  upvotes_count: integer('upvotes_count').notNull().default(0),
  last_activity_at: timestamp('last_activity_at', { withTimezone: true }).notNull().defaultNow(),
  approved_at: timestamp('approved_at', { withTimezone: true }),
  created_at: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updated_at: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  deleted_at: timestamp('deleted_at', { withTimezone: true }),
}, (t) => ({
  statusActivityIdx: index('forum_threads_status_activity_idx').on(t.status, t.last_activity_at.desc()),
  authorIdx: index('forum_threads_author_idx').on(t.author_id),
}));

export const forumVotes = pgTable('forum_votes', {
  thread_id: uuid('thread_id').references(() => forumThreads.id, { onDelete: 'cascade' }).notNull(),
  user_id: uuid('user_id').references(() => users.id).notNull(),
  created_at: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  pk: primaryKey({ columns: [t.thread_id, t.user_id] }),
}));

// Denúncia de um tópico OU de um comentário do fórum (forum_reports_target_chk).
export const forumReports = pgTable('forum_reports', {
  id: uuid('id').defaultRandom().primaryKey(),
  thread_id: uuid('thread_id').references(() => forumThreads.id, { onDelete: 'cascade' }),
  comment_id: uuid('comment_id').references(() => comments.id, { onDelete: 'cascade' }),
  reporter_id: uuid('reporter_id').references(() => users.id).notNull(),
  reason: text('reason').notNull(),
  status: text('status', { enum: ['open', 'resolved'] }).notNull().default('open'),
  created_at: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  resolved_at: timestamp('resolved_at', { withTimezone: true }),
});

// relations

export const usersRelations = relations(users, ({ many }) => ({
  posts: many(posts),
  comments: many(comments),
}));

export const postsRelations = relations(posts, ({ one, many }) => ({
  author: one(users, {
    fields: [posts.author_id],
    references: [users.id],
  }),
  postTags: many(postTags), //server.ts puxa aqui
  comments: many(comments),
}));

export const postTagsRelations = relations(postTags, ({ one }) => ({
  post: one(posts, {
    fields: [postTags.post_id],
    references: [posts.id],
  }),
  tag: one(tags, {
    fields: [postTags.tag_id],
    references: [tags.id],
  }),
}));

export const commentsRelations = relations(comments, ({ one, many }) => ({
  post: one(posts, {
    fields: [comments.post_id],
    references: [posts.id],
  }),
  user: one(users, {
    fields: [comments.user_id],
    references: [users.id],
  }),
  thread: one(forumThreads, {
    fields: [comments.forum_thread_id],
    references: [forumThreads.id],
  }),
  parent: one(comments, {
    fields: [comments.parent_id],
    references: [comments.id],
    relationName: 'replies',
  }),
  replies: many(comments, { relationName: 'replies' }),
}));

export const forumThreadsRelations = relations(forumThreads, ({ one, many }) => ({
  author: one(users, {
    fields: [forumThreads.author_id],
    references: [users.id],
  }),
  comments: many(comments),
}));

export const forumReportsRelations = relations(forumReports, ({ one }) => ({
  reporter: one(users, {
    fields: [forumReports.reporter_id],
    references: [users.id],
  }),
  thread: one(forumThreads, {
    fields: [forumReports.thread_id],
    references: [forumThreads.id],
  }),
  comment: one(comments, {
    fields: [forumReports.comment_id],
    references: [comments.id],
  }),
}));

export const suggestionsRelations = relations(suggestions, ({ one }) => ({
  user: one(users, {
    fields: [suggestions.user_id],
    references: [users.id],
  }),
}));