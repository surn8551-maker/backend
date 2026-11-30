import { Global, Injectable, Module, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';

@Injectable()
export class PrismaService extends PrismaClient implements OnModuleInit, OnModuleDestroy {
  async onModuleInit(): Promise<void> {
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        await this.$connect();
        return;
      } catch (e) {
        if (attempt === 1) {
          await new Promise((r) => setTimeout(r, 1500));
          continue;
        }
        console.warn(`[PrismaService] PostgreSQL not available at DATABASE_URL: ${(e as Error).message}`);
      }
    }
  }
  async onModuleDestroy(): Promise<void> {
    try {
      await this.$disconnect();
    } catch {
      /* ignore */
    }
  }
}

@Global()
@Module({ providers: [PrismaService], exports: [PrismaService] })
export class PrismaModule {}
