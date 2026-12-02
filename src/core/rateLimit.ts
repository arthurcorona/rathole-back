import { FastifyInstance, FastifyRequest } from 'fastify';

// O rate-limit global conta por IP, e atrás do proxy do Render o IP visto é o do proxy
// (o mesmo para todo mundo). Nas rotas de escrita com login, conte por usuário.
// O token só é decodificado aqui, sem verificar: serve de chave do balde; quem
// recusa token inválido é o authenticate da rota.
export function perUserKey(app: FastifyInstance) {
  return (request: FastifyRequest): string => {
    const token = request.headers.authorization?.replace(/^Bearer\s+/i, '');
    if (token) {
      try {
        const decoded = app.jwt.decode<{ id?: string }>(token);
        if (decoded?.id) return `user:${decoded.id}`;
      } catch {
        // token malformado
      }
    }
    return request.ip;
  };
}

/** Config de rota: no máximo `max` pedidos por usuário na janela. */
export function userRateLimit(app: FastifyInstance, max: number, timeWindow: string) {
  return { rateLimit: { max, timeWindow, keyGenerator: perUserKey(app) } };
}
