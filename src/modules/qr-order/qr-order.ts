import { Body, Controller, Delete, Get, HttpCode, Injectable, Module, Param, Post, Put, UseGuards } from '@nestjs/common';
import { z } from 'zod';
import { tableSchema, type TableDto } from '../../shared';
import { PrismaService } from '../../prisma/prisma.service';
import { Perm, StaffGuard } from '../../common/auth';
import { appError } from '../../common/errors';
import { ZodPipe } from '../../common/zod.pipe';
import { randomToken } from '../../common/util';

export const tableDto = (t: { id: string; label: string; token: string; active: boolean }): TableDto => ({
  id: t.id,
  label: t.label,
  token: t.token,
  active: t.active,
});

@Injectable()
export class QrOrderService {
  constructor(private readonly prisma: PrismaService) {}

  /** Resolves table by scanned QR token. Throws 404 if invalid or inactive. */
  async tableByToken(token: string): Promise<{ label: string; token: string }> {
    const t = await this.prisma.diningTable.findUnique({ where: { token } });
    if (!t || !t.active) throw appError(404, 'TABLE_INVALID', 'This table QR code is not valid. Please ask the staff.');
    return { label: t.label, token: t.token };
  }

  /** Validates a table token during order placement. */
  async validateTableToken(token: string) {
    const t = await this.prisma.diningTable.findUnique({ where: { token } });
    if (!t || !t.active) throw appError(400, 'TABLE_INVALID', 'Table QR code is no longer valid. Please rescan or choose takeaway.');
    return t;
  }

  async listTables(): Promise<TableDto[]> {
    return (await this.prisma.diningTable.findMany({ orderBy: { label: 'asc' } })).map(tableDto);
  }

  async createTable(input: z.infer<typeof tableSchema>): Promise<TableDto> {
    return tableDto(await this.prisma.diningTable.create({ data: { ...input, token: randomToken() } }));
  }

  async updateTable(id: string, input: z.infer<typeof tableSchema>): Promise<TableDto> {
    return tableDto(await this.prisma.diningTable.update({ where: { id }, data: input }));
  }

  /** Issues a new QR token; previously printed QR codes for this table stop working. */
  async regenerate(id: string): Promise<TableDto> {
    return tableDto(await this.prisma.diningTable.update({ where: { id }, data: { token: randomToken() } }));
  }

  async deleteTable(id: string): Promise<void> {
    const used = await this.prisma.order.count({ where: { tableId: id } });
    if (used > 0) throw appError(409, 'TABLE_IN_USE', 'This table has order history. Deactivate it instead.');
    await this.prisma.diningTable.delete({ where: { id } });
  }
}

@Controller()
export class QrOrderController {
  constructor(private readonly qrOrder: QrOrderService) {}

  // ----- Public QR scan -----
  @Get('tables/by-token/:token')
  tableByToken(@Param('token') token: string) {
    return this.qrOrder.tableByToken(token);
  }

  // ----- Admin: tables & QR codes -----
  @Get('admin/tables')
  @UseGuards(StaffGuard)
  @Perm('tables.manage')
  tables() {
    return this.qrOrder.listTables();
  }

  @Post('admin/tables')
  @UseGuards(StaffGuard)
  @Perm('tables.manage')
  createTable(@Body(new ZodPipe(tableSchema)) b: z.infer<typeof tableSchema>) {
    return this.qrOrder.createTable(b);
  }

  @Put('admin/tables/:id')
  @UseGuards(StaffGuard)
  @Perm('tables.manage')
  updateTable(@Param('id') id: string, @Body(new ZodPipe(tableSchema)) b: z.infer<typeof tableSchema>) {
    return this.qrOrder.updateTable(id, b);
  }

  @Post('admin/tables/:id/regenerate')
  @UseGuards(StaffGuard)
  @Perm('tables.manage')
  regenerate(@Param('id') id: string) {
    return this.qrOrder.regenerate(id);
  }

  @Delete('admin/tables/:id')
  @HttpCode(204)
  @UseGuards(StaffGuard)
  @Perm('tables.manage')
  deleteTable(@Param('id') id: string) {
    return this.qrOrder.deleteTable(id);
  }
}

@Module({
  providers: [QrOrderService],
  controllers: [QrOrderController],
  exports: [QrOrderService],
})
export class QrOrderModule {}
