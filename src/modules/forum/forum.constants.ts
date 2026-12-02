// Categorias fixas do fórum. Para trocar, mude só esta lista: o front busca daqui (GET /forum/meta).
// Tirar uma categoria não apaga os tópicos dela; eles só deixam de aparecer no filtro.
export const FORUM_CATEGORIES = [
  { slug: 'osint', label: 'OSINT' },
  { slug: 'seguranca', label: 'Segurança' },
  { slug: 'noticias', label: 'Notícias e Radar' },
  { slug: 'off-topic', label: 'Off-topic' },
] as const;

export type ForumCategory = (typeof FORUM_CATEGORIES)[number]['slug'];

export const FORUM_CATEGORY_SLUGS = FORUM_CATEGORIES.map((c) => c.slug) as [ForumCategory, ...ForumCategory[]];

/** Usuário comum pode ter no máximo isto de tópicos esperando aprovação ao mesmo tempo. */
export const MAX_PENDING_PER_USER = 3;

/** Texto que fica no lugar de um comentário apagado de vez pela moderação. */
export const PURGED_COMMENT_TEXT = '[removido pela moderação]';
