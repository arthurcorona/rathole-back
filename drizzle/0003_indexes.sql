-- Índices para consultas reais das rotas (análise de 2026-11-20, EXPLAIN ANALYZE em banco local).
-- Aplicar com: npm run db:sql -- drizzle/0003_indexes.sql   (roda numa transação: se algo falhar, nada fica aplicado)
--
-- Por que sem CONCURRENTLY: hoje as tabelas têm poucas dezenas de linhas, então o CREATE INDEX trava a escrita
-- por milissegundos. CONCURRENTLY também não roda dentro de transação (o db:sql abre uma).
-- Se alguma dessas tabelas passar de ~100 mil linhas antes de aplicar, rode cada CREATE com CONCURRENTLY, fora de transação.

-- GET /posts/:postId/comments
--   where post_id = $1 and deleted_at is null order by created_at desc
--   Sem índice: Seq Scan na tabela inteira (100 mil comentários no teste: 25 ms).
--   Parcial: só comentários não apagados, que são os únicos que a rota lê.
CREATE INDEX IF NOT EXISTS comments_post_id_created_at_idx
  ON comments (post_id, created_at DESC)
  WHERE deleted_at IS NULL;

-- GET /posts com usuário logado (marca has_voted)
--   select ... from post_votes where user_id = $1
--   O unique (post_id, user_id) começa por post_id e não serve para buscar só por user_id.
--   Sem índice: Seq Scan (200 mil votos no teste: 8 ms).
CREATE INDEX IF NOT EXISTS post_votes_user_id_idx
  ON post_votes (user_id);

-- GET /suggestions com usuário logado (votos do usuário) e DELETE /suggestions/:id/vote
--   where user_id = $1                      |  where suggestion_id = $1 and user_id = $2
--   Também corrige um bug: suggestion_votes não tinha unique, então o "You already voted" (erro 23505)
--   nunca disparava e o mesmo usuário podia votar várias vezes.
--   Se já houver votos duplicados no banco, este CREATE falha e a migração inteira é desfeita.
--   Conferir antes:  select user_id, suggestion_id, count(*) from suggestion_votes group by 1, 2 having count(*) > 1;
CREATE UNIQUE INDEX IF NOT EXISTS suggestion_votes_user_id_suggestion_id_uq
  ON suggestion_votes (user_id, suggestion_id);
