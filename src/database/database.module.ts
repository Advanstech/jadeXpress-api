import { Module, Global, Inject } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { drizzle } from 'drizzle-orm/neon-serverless';
import { Pool } from '@neondatabase/serverless';
import * as schema from './schema';

export const DRIZZLE = Symbol('DRIZZLE');

export type DrizzleDB = ReturnType<typeof drizzle<typeof schema>>;

@Global()
@Module({
  providers: [
    {
      provide: DRIZZLE,
      inject: [ConfigService],
      useFactory: (config: ConfigService) => {
        const url = config.getOrThrow<string>('database.url');
        const pool = new Pool({
          connectionString: url,
          // Bounded pool — prevents connection sprawl under burst load
          max: 20,
          // Reclaim idle connections so Neon compute can scale down
          idleTimeoutMillis: 30_000,
          // Allow time for Neon cold-start wake-up (compute may be suspended)
          connectionTimeoutMillis: 30_000,
        });
        
        // Prevent idle client errors from crashing the Node.js process.
        // With @neondatabase/serverless these arrive as WebSocket ErrorEvents
        // (type/defaultPrevented/timeStamp, no message) when Neon or the
        // network drops an idle socket. The pool discards the dead client and
        // opens a fresh connection on the next query, so this is recoverable.
        pool.on('error', (err: Error & { error?: Error; code?: string }) => {
          const detail =
            err?.message || err?.error?.message || err?.code || 'WebSocket closed';
          console.warn(
            `[DB Pool] Idle client dropped (${detail}) — pool will reconnect on next query`,
          );
        });
        
        return drizzle(pool, { schema });
      },
    },
  ],
  exports: [DRIZZLE],
})
export class DatabaseModule {
  constructor(@Inject(DRIZZLE) private readonly db: DrizzleDB) {}

  async onModuleDestroy() {
    await this.db.$client.end();
  }
}
