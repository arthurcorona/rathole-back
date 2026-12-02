import fastify, { FastifyInstance } from 'fastify';
// Configurações
import { setupPlugins } from './src/core/setup';
import { setupDecorators } from './src/core/decorators';


// Rotas
import { authRoutes } from './src/modules/auth/auth.routes';
import { postRoutes } from './src/modules/posts/posts.routes';
import { commentRoutes } from './src/modules/comments/comments.routes';
import { suggestionRoutes } from './src/modules/suggestions/suggestions.routes';
import { uploadRoutes } from './src/modules/uploads/uploads.routes';
import { userRoutes } from './src/modules/users/users.routes';
import { radarRoutes } from './src/modules/radar/radar.routes';
import { osintRoutes } from './src/modules/osint/osint.routes';
import { forumRoutes } from './src/modules/forum/forum.routes';

export const app: FastifyInstance = fastify({ logger: true });

export async function buildApp() {
  await setupPlugins(app);
  await setupDecorators(app);

  // Health check (Render faz ping aqui pra saber se o serviço está de pé)
  app.get('/health', async () => ({ status: 'ok' }));

  app.register(authRoutes, { prefix: '/auth' });
  app.register(postRoutes, { prefix: '/posts' });
  app.register(suggestionRoutes, { prefix: '/suggestions' });
  app.register(userRoutes, { prefix: '/users' });
  app.register(radarRoutes, { prefix: '/radar' });
  app.register(osintRoutes, { prefix: '/osint' });
  app.register(forumRoutes, { prefix: '/forum' });

  app.register(commentRoutes);
  app.register(uploadRoutes);
}