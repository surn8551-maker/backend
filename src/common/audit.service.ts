import { Global, Injectable, Module } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';

type Tx = Prisma.TransactionClient | PrismaService;

/** Append-only audit trail for admin actions that affect money, staff or compliance. */
@Injectable()
export class AuditService {
  constructor(private readonly prisma: PrismaService) {}

  async log(
    actorId: string | null,
    action: string,
    entity: string,
    entityId: string | null,
    data?: Prisma.InputJsonValue,
    tx: Tx = this.prisma,
  ): Promise<void> {
    await tx.auditLog.create({ data: { actorId, action, entity, entityId, data } });
  }
}

@Global()
@Module({ providers: [AuditService], exports: [AuditService] })
export class AuditModule {}
