import { Body, Controller, Delete, Get, Global, HttpCode, Injectable, Module, Param, Post, Put, Query, UseGuards } from '@nestjs/common';
import { Prisma, type Branch, type Coupon } from '@prisma/client';
import { branchSchema, couponCovers, couponSchema, formatINR, isItemCoupon, type BranchDto, type BranchInput, type CouponDto, type CouponInput, type PublicBranchDto } from '../../shared';
import { PrismaService } from '../../prisma/prisma.service';
import { AuditService } from '../../common/audit.service';
import { assertBranchAccess, branchScopeList, CurrentStaff, Perm, StaffGuard, type StaffPrincipal } from '../../common/auth';
import { appError, notFound } from '../../common/errors';
import { hashPassword } from '../../common/password';
import { ZodPipe } from '../../common/zod.pipe';
import { iso } from '../../common/util';

type Tx = Prisma.TransactionClient | PrismaService;

const todayIST = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());

const branchDto = (b: Branch, loginEmail: string | null = null): BranchDto => ({
  id: b.id,
  code: b.code,
  name: b.name,
  address: b.address,
  phone: b.phone,
  gstin: b.gstin,
  fssaiNo: b.fssaiNo,
  gstEnabled: b.gstEnabled,
  isMain: b.isMain,
  active: b.active,
  loginEmail,
});

@Injectable()
export class BranchesService {
  constructor(private readonly prisma: PrismaService, private readonly audit: AuditService) {}

  main(): Promise<Branch> {
    return this.prisma.branch.findFirstOrThrow({ where: { isMain: true } });
  }

  async get(id: string): Promise<Branch> {
    const b = await this.prisma.branch.findUnique({ where: { id } });
    if (!b) throw notFound('Branch');
    return b;
  }

  /** Branch from a scanned QR; undefined preserves legacy `/menu` main-branch QR links while empty/invalid codes fail closed. */
  async byCode(code?: string): Promise<Branch> {
    if (code === undefined) return this.main();
    const clean = code.trim().toUpperCase();
    if (!clean) throw appError(404, 'BRANCH_INVALID', 'This QR code is not valid. Please ask the staff.');
    const b = await this.prisma.branch.findUnique({ where: { code: clean } });
    if (!b) throw appError(404, 'BRANCH_INVALID', 'This QR code is not valid. Please ask the staff.');
    return b;
  }

  async openByCode(code?: string): Promise<Branch> {
    if (code === undefined || !code.trim()) {
      throw appError(400, 'BRANCH_REQUIRED', 'Please scan your branch QR code before ordering.');
    }
    const b = await this.byCode(code);
    if (!b.active) throw appError(409, 'BRANCH_CLOSED', `${b.name} is not taking orders right now.`);
    return b;
  }

  private async branchEmailMap(branchIds: string[]): Promise<Map<string, string>> {
    const map = new Map<string, string>();
    if (!branchIds.length) return map;
    const rows = await this.prisma.employee.findMany({
      where: {
        role: 'MANAGER',
        email: { not: null },
        OR: [{ branchId: { in: branchIds } }, { branches: { some: { branchId: { in: branchIds } } } }],
      },
      include: { branches: true },
      orderBy: [{ active: 'desc' }, { createdAt: 'asc' }],
    });
    for (const r of rows) {
      if (!r.email) continue;
      for (const eb of r.branches) if (!map.has(eb.branchId)) map.set(eb.branchId, r.email);
      if (r.branchId && !map.has(r.branchId)) map.set(r.branchId, r.email);
    }
    return map;
  }

  private findBranchManager(tx: Tx, branchId: string) {
    return tx.employee.findFirst({
      where: {
        role: 'MANAGER',
        email: { not: null },
        OR: [{ branchId }, { branches: { some: { branchId } } }],
      },
      orderBy: [{ active: 'desc' }, { createdAt: 'asc' }],
    });
  }

  private async assertEmailFree(email: string, excludeEmployeeId?: string) {
    const clash = await this.prisma.employee.findFirst({ where: { OR: [{ email }, { username: email }] } });
    if (clash && clash.id !== excludeEmployeeId) {
      throw appError(409, 'CONFLICT', 'This email is already used by another account', {
        fieldErrors: { loginEmail: ['This email is already in use'] },
      });
    }
  }

  async list(): Promise<BranchDto[]> {
    const rows = await this.prisma.branch.findMany({ orderBy: [{ isMain: 'desc' }, { createdAt: 'asc' }] });
    const emails = await this.branchEmailMap(rows.map((r) => r.id));
    return rows.map((b) => branchDto(b, emails.get(b.id) ?? null));
  }

  async listPublic(): Promise<PublicBranchDto[]> {
    return this.prisma.branch.findMany({
      where: { active: true },
      orderBy: [{ isMain: 'desc' }, { createdAt: 'asc' }],
      select: { id: true, code: true, name: true, address: true, isMain: true },
    });
  }

  async listForIds(ids: string[]): Promise<BranchDto[]> {
    if (!ids.length) return [];
    const rows = await this.prisma.branch.findMany({ where: { id: { in: ids }, active: true }, orderBy: [{ isMain: 'desc' }, { createdAt: 'asc' }] });
    const emails = await this.branchEmailMap(rows.map((r) => r.id));
    return rows.map((b) => branchDto(b, emails.get(b.id) ?? null));
  }

  async create(input: BranchInput, actorId: string): Promise<BranchDto> {
    if (await this.prisma.branch.findUnique({ where: { code: input.code } })) {
      throw appError(409, 'CONFLICT', 'This code is already used', { fieldErrors: { code: ['Code already used'] } });
    }
    const email = input.loginEmail?.trim().toLowerCase() || '';
    const password = input.loginPassword || '';
    if (email && !password) {
      throw appError(400, 'VALIDATION', 'Set a password for the branch manager login', {
        fieldErrors: { loginPassword: ['Password is required (at least 8 characters)'] },
      });
    }
    if (password && !email) {
      throw appError(400, 'VALIDATION', 'Enter a branch manager login email', {
        fieldErrors: { loginEmail: ['Email is required'] },
      });
    }
    if (email) await this.assertEmailFree(email);
    const passwordHash = password ? await hashPassword(password) : null;
    const { loginEmail: _e, loginPassword: _p, ...branchInput } = input;
    const main = await this.main();
    try {
      const b = await this.prisma.$transaction(async (tx) => {
        const created = await tx.branch.create({
          data: { ...branchInput, gstin: branchInput.gstin || null, fssaiNo: branchInput.fssaiNo || null, gstEnabled: main.gstEnabled },
        });
        let managerId: string | undefined;
        if (email && passwordHash) {
          const mgr = await tx.employee.create({
            data: {
              name: `${created.name} Manager`,
              designation: 'Branch Manager',
              role: 'MANAGER',
              branchId: created.id,
              joinDate: todayIST(),
              active: true,
              email,
              username: null,
              passwordHash,
              branches: { create: { branchId: created.id } },
            },
          });
          managerId = mgr.id;
        }
        await this.audit.log(actorId, 'branch.create', 'Branch', created.id, { code: created.code, name: created.name, ...(managerId ? { managerId } : {}) }, tx);
        return created;
      });
      return branchDto(b, email || null);
    } catch (e) {
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
        throw appError(409, 'CONFLICT', 'This email is already used by another account', {
          fieldErrors: { loginEmail: ['This email is already in use'] },
        });
      }
      throw e;
    }
  }

  async update(id: string, input: BranchInput, actorId: string): Promise<BranchDto> {
    const before = await this.get(id);
    if (before.isMain && !input.active) throw appError(400, 'MAIN_BRANCH', 'The main branch cannot be switched off');
    const existingMgr = await this.findBranchManager(this.prisma, id);
    const email = input.loginEmail?.trim().toLowerCase() || '';
    const password = input.loginPassword || '';
    if (password && !email) {
      throw appError(400, 'VALIDATION', 'Enter a branch manager login email', { fieldErrors: { loginEmail: ['Email is required'] } });
    }
    if (!existingMgr && email && !password) {
      throw appError(400, 'VALIDATION', 'Set a password for the new branch manager login', {
        fieldErrors: { loginPassword: ['Password is required (at least 8 characters)'] },
      });
    }
    if (existingMgr && email && email !== existingMgr.email) await this.assertEmailFree(email, existingMgr.id);
    else if (!existingMgr && email) await this.assertEmailFree(email);
    const passwordHash = password ? await hashPassword(password) : undefined;
    // The code is part of printed QR codes and bill numbers, so it never changes.
    const { code: _code, loginEmail: _e, loginPassword: _p, ...data } = input;
    try {
      const b = await this.prisma.$transaction(async (tx) => {
        const updated = await tx.branch.update({ where: { id }, data: { ...data, gstin: data.gstin || null, fssaiNo: data.fssaiNo || null } });
        if (existingMgr && ((email && email !== existingMgr.email) || passwordHash)) {
          await tx.employee.update({
            where: { id: existingMgr.id },
            data: { ...(email ? { email } : {}), ...(passwordHash ? { passwordHash, sessionVersion: { increment: 1 } } : {}) },
          });
        } else if (!existingMgr && email && passwordHash) {
          await tx.employee.create({
            data: {
              name: `${updated.name} Manager`,
              designation: 'Branch Manager',
              role: 'MANAGER',
              branchId: updated.id,
              joinDate: todayIST(),
              active: true,
              email,
              username: null,
              passwordHash,
              branches: { create: { branchId: updated.id } },
            },
          });
        }
        await this.audit.log(actorId, 'branch.update', 'Branch', id, {
          name: [before.name, updated.name],
          active: [before.active, updated.active],
          gstin: [before.gstin, updated.gstin],
        }, tx);
        return updated;
      });
      return branchDto(b, email || existingMgr?.email || null);
    } catch (e) {
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
        throw appError(409, 'CONFLICT', 'This email is already used by another account', {
          fieldErrors: { loginEmail: ['This email is already in use'] },
        });
      }
      throw e;
    }
  }
}

/** Abandoned unpaid orders release their coupon use after this long. */
const COUPON_HOLD_MS = 3 * 3600_000;
const activeUse = (): Prisma.OrderWhereInput => ({
  OR: [{ paymentStatus: 'PAID' }, { paymentStatus: 'UNPAID', status: 'PLACED', createdAt: { gte: new Date(Date.now() - COUPON_HOLD_MS) } }],
});

@Injectable()
export class CouponsService {
  constructor(private readonly prisma: PrismaService, private readonly audit: AuditService, private readonly branches: BranchesService) {}

  /** Checks a code for this branch, customer and amount. Pass lock=true inside the order transaction so limits hold under concurrency. */
  async resolve(tx: Tx, code: string, at: { branchId: string; customerId: string; amountPaise: number; items: readonly { menuItemId: string; categoryId: string }[] }, lock = false): Promise<Coupon> {
    if (lock) await tx.$queryRaw`SELECT id FROM "Coupon" WHERE code = ${code} FOR UPDATE`;
    const c = await tx.coupon.findUnique({ where: { code } });
    const now = new Date();
    const fail = (m: string) => appError(400, 'COUPON_INVALID', m, { fieldErrors: { couponCode: [m] } });
    if (!c || !c.active || (c.branchId !== null && c.branchId !== at.branchId)) throw fail('This coupon is not valid here');
    if (c.startsAt && c.startsAt > now) throw fail('This coupon is not active yet');
    if (c.endsAt && c.endsAt < now) throw fail('This coupon has expired');
    if (isItemCoupon(c) && !at.items.some((i) => couponCovers(c, i))) {
      const [items, cats] = await Promise.all([
        tx.menuItem.findMany({ where: { id: { in: c.itemIds }, deletedAt: null }, select: { name: true } }),
        tx.category.findMany({ where: { id: { in: c.categoryIds }, deletedAt: null }, select: { name: true } }),
      ]);
      const names = [...items, ...cats].map((x) => x.name);
      throw fail(names.length ? `This coupon is only for ${names.slice(0, 4).join(', ')}${names.length > 4 ? ' and more' : ''}` : 'This coupon is not valid here');
    }
    if (at.amountPaise < c.minOrderPaise) throw fail(`Add items worth ${formatINR(c.minOrderPaise - at.amountPaise)} more to use this coupon`);
    if (c.usageLimit !== null && (await tx.order.count({ where: { couponId: c.id, ...activeUse() } })) >= c.usageLimit) throw fail('This coupon has been fully used');
    if (c.perCustomerLimit !== null && (await tx.order.count({ where: { couponId: c.id, customerId: at.customerId, ...activeUse() } })) >= c.perCustomerLimit) {
      throw fail('You have already used this coupon');
    }
    return c;
  }

  async listPublic(branchCode?: string) {
    const branch = await this.branches.byCode(branchCode);
    const [rows, uses] = await Promise.all([
      this.prisma.coupon.findMany({
        where: {
          active: true,
          OR: [{ branchId: branch.id }, { branchId: null }],
        },
        orderBy: { createdAt: 'desc' },
        select: {
          id: true,
          code: true,
          type: true,
          value: true,
          maxDiscountPaise: true,
          minOrderPaise: true,
          itemIds: true,
          categoryIds: true,
          startsAt: true,
          endsAt: true,
          usageLimit: true,
        },
      }),
      this.prisma.order.groupBy({ by: ['couponId'], where: { couponId: { not: null }, ...activeUse() }, _count: { _all: true } }),
    ]);
    const used = new Map(uses.map((u) => [u.couponId, u._count._all]));
    return rows.map((c) => ({
      code: c.code,
      type: c.type,
      value: c.value,
      maxDiscountPaise: c.maxDiscountPaise,
      minOrderPaise: c.minOrderPaise,
      itemIds: c.itemIds,
      categoryIds: c.categoryIds,
      startsAt: iso(c.startsAt),
      endsAt: iso(c.endsAt),
      exhausted: c.usageLimit !== null && (used.get(c.id) ?? 0) >= c.usageLimit,
    }));
  }

  async list(branchIds?: string[]): Promise<CouponDto[]> {
    const where: Prisma.CouponWhereInput = branchIds ? { branchId: { in: branchIds } } : {};
    const [rows, uses] = await Promise.all([
      this.prisma.coupon.findMany({ where, orderBy: { createdAt: 'desc' } }),
      this.prisma.order.groupBy({ by: ['couponId'], where: { couponId: { not: null }, ...activeUse() }, _count: { _all: true } }),
    ]);
    const used = new Map(uses.map((u) => [u.couponId, u._count._all]));
    return rows.map((c) => ({
      id: c.id,
      code: c.code,
      type: c.type,
      value: c.value,
      maxDiscountPaise: c.maxDiscountPaise,
      minOrderPaise: c.minOrderPaise,
      itemIds: c.itemIds,
      categoryIds: c.categoryIds,
      branchId: c.branchId,
      startsAt: iso(c.startsAt),
      endsAt: iso(c.endsAt),
      usageLimit: c.usageLimit,
      perCustomerLimit: c.perCustomerLimit,
      active: c.active,
      used: used.get(c.id) ?? 0,
    }));
  }

  async save(id: string | null, input: CouponInput, actor: StaffPrincipal) {
    if (actor.role !== 'OWNER') {
      if (!input.branchId) throw appError(403, 'FORBIDDEN', 'Choose one of your assigned branches');
      assertBranchAccess(actor, input.branchId);
    }
    if (input.branchId) await this.branches.get(input.branchId);
    const clash = await this.prisma.coupon.findUnique({ where: { code: input.code } });
    if (clash && clash.id !== id) throw appError(409, 'CONFLICT', 'This coupon code already exists', { fieldErrors: { code: ['Code already used'] } });
    const [nItems, nCats] = await Promise.all([
      this.prisma.menuItem.count({
        where: {
          id: { in: input.itemIds },
          ...(actor.role !== 'OWNER' && input.branchId ? { branchId: input.branchId } : {}),
        },
      }),
      this.prisma.category.count({ where: { id: { in: input.categoryIds } } }),
    ]);
    if (nItems !== new Set(input.itemIds).size || nCats !== new Set(input.categoryIds).size) {
      throw appError(400, 'VALIDATION', 'Choose dishes from the menu', { fieldErrors: { itemIds: ['Unknown dish or category'] } });
    }
    const data = {
      code: input.code,
      itemIds: [...new Set(input.itemIds)],
      categoryIds: [...new Set(input.categoryIds)],
      type: input.type,
      value: input.value,
      maxDiscountPaise: input.type === 'PERCENT' ? input.maxDiscountPaise ?? null : null,
      minOrderPaise: input.minOrderPaise,
      branchId: input.branchId || null,
      startsAt: input.startsAt ? new Date(input.startsAt) : null,
      endsAt: input.endsAt ? new Date(input.endsAt) : null,
      usageLimit: input.usageLimit ?? null,
      perCustomerLimit: input.perCustomerLimit ?? null,
      active: input.active,
    };
    if (id) {
      const existing = await this.prisma.coupon.findUnique({ where: { id } });
      if (!existing) throw notFound('Coupon');
      if (actor.role !== 'OWNER') {
        if (!existing.branchId) throw appError(403, 'FORBIDDEN', 'Only the owner can edit all-branch coupons');
        assertBranchAccess(actor, existing.branchId);
      }
    }
    const c = id ? await this.prisma.coupon.update({ where: { id }, data }) : await this.prisma.coupon.create({ data });
    await this.audit.log(actor.id, id ? 'coupon.update' : 'coupon.create', 'Coupon', c.id, { code: c.code, type: c.type, value: c.value, active: c.active, branchId: c.branchId, itemIds: c.itemIds, categoryIds: c.categoryIds });
    return { id: c.id };
  }

  async remove(id: string, actor: StaffPrincipal) {
    const c = await this.prisma.coupon.findUnique({ where: { id } });
    if (!c) throw notFound('Coupon');
    if (actor.role !== 'OWNER') {
      if (!c.branchId) throw appError(403, 'FORBIDDEN', 'Only the owner can delete all-branch coupons');
      assertBranchAccess(actor, c.branchId);
    }
    await this.prisma.coupon.delete({ where: { id } });
    await this.audit.log(actor.id, 'coupon.delete', 'Coupon', id, { code: c.code });
  }
}

@Controller('branches')
export class PublicBranchesController {
  constructor(private readonly svc: BranchesService, private readonly coupons: CouponsService) {}

  @Get('public')
  listPublic() {
    return this.svc.listPublic();
  }

  @Get('coupons')
  listPublicCoupons(@Query('branch') branch?: string) {
    return this.coupons.listPublic(branch);
  }
}

@Controller('admin/branches')
@UseGuards(StaffGuard)
export class BranchesController {
  constructor(private readonly svc: BranchesService) {}

  @Get()
  list(@CurrentStaff() s: StaffPrincipal) {
    if (s.role === 'OWNER') return this.svc.list();
    return this.svc.listForIds(s.branches.map((b) => b.id));
  }

  @Get('qr')
  @Perm('qr.view')
  async bannerQr(@CurrentStaff() s: StaffPrincipal, @Query('branchId') branchId?: string) {
    const scope = branchScopeList(s, branchId);
    const targetId = scope?.[0];
    const b = targetId
      ? (await this.svc.listForIds([targetId]))[0]
      : await this.svc.main();
    if (!b) throw notFound('Branch');
    return {
      branchId: b.id,
      branchCode: b.code,
      branchName: b.name,
      active: b.active,
      menuPath: `/menu?branch=${encodeURIComponent(b.code)}`,
    };
  }

  @Post()
  @Perm('branches.manage')
  create(@Body(new ZodPipe(branchSchema)) b: BranchInput, @CurrentStaff() s: StaffPrincipal) {
    return this.svc.create(b, s.id);
  }

  @Put(':id')
  @Perm('branches.manage')
  update(@Param('id') id: string, @Body(new ZodPipe(branchSchema)) b: BranchInput, @CurrentStaff() s: StaffPrincipal) {
    return this.svc.update(id, b, s.id);
  }
}

@Controller('admin/coupons')
@UseGuards(StaffGuard)
@Perm('menu.edit')
export class CouponsController {
  constructor(private readonly svc: CouponsService) {}

  @Get()
  list(@CurrentStaff() s: StaffPrincipal) {
    return this.svc.list(branchScopeList(s));
  }

  @Post()
  create(@Body(new ZodPipe(couponSchema)) b: CouponInput, @CurrentStaff() s: StaffPrincipal) {
    return this.svc.save(null, b, s);
  }

  @Put(':id')
  update(@Param('id') id: string, @Body(new ZodPipe(couponSchema)) b: CouponInput, @CurrentStaff() s: StaffPrincipal) {
    return this.svc.save(id, b, s);
  }

  @Delete(':id')
  @HttpCode(204)
  remove(@Param('id') id: string, @CurrentStaff() s: StaffPrincipal) {
    return this.svc.remove(id, s);
  }
}

@Global()
@Module({ providers: [BranchesService, CouponsService], controllers: [PublicBranchesController, BranchesController, CouponsController], exports: [BranchesService, CouponsService] })
export class BranchesModule {}
