import { Body, Controller, Delete, Get, HttpCode, Injectable, Module, Param, Patch, Post, Put, UseGuards, Query } from '@nestjs/common';
import type { Branch, Category, MenuItem, MenuItemVariant, Offer } from '@prisma/client';
import {
  availabilitySchema,
  bestOffer,
  branchPriceSchema,
  categorySchema,
  formatServingSize,
  menuItemSchema,
  offerSchema,
  type CategoryDto,
  type CategoryInput,
  type MenuItemDto,
  type MenuItemInput,
  type MenuItemVariantDto,
  type OfferDto,
  type OfferInput,
  type OfferRule,
  type PublicMenu,
} from '../../shared';
import { z } from 'zod';
import { PrismaService } from '../../prisma/prisma.service';
import { AuditService } from '../../common/audit.service';
import { assertBranchAccess, branchScopeList, CurrentStaff, Perm, StaffGuard, type StaffPrincipal } from '../../common/auth';
import { appError, notFound } from '../../common/errors';
import { ZodPipe } from '../../common/zod.pipe';
import { iso, randomToken } from '../../common/util';
import { BranchesService } from '../branches/branches';
import { UploadsModule, UploadsService } from '../uploads/uploads';

export const toOfferRule = (o: Offer): OfferRule => ({
  id: o.id,
  name: o.name,
  type: o.type,
  value: o.value,
  itemId: o.itemId,
  categoryId: o.categoryId,
  active: o.active,
  startsAt: o.startsAt,
  endsAt: o.endsAt,
});

const variantDto = (v: MenuItemVariant): MenuItemVariantDto => ({
  id: v.id,
  quantity: v.quantity,
  unit: v.unit,
  label: v.label,
  pricePaise: v.pricePaise,
  sortOrder: v.sortOrder,
  available: v.available,
});

const itemDto = (i: MenuItem & { variants?: MenuItemVariant[] }): MenuItemDto => ({
  id: i.id,
  categoryId: i.categoryId,
  branchId: i.branchId ?? null,
  name: i.name,
  description: i.description,
  pricePaise: i.pricePaise,
  isVeg: i.isVeg,
  available: i.available,
  imageUrl: i.imageUrl,
  sortOrder: i.sortOrder,
  variants: (i.variants ?? []).map(variantDto),
});

/** Live-able offers strictly assigned to this branch. */
export const offersAt = (branchId: string) => ({ active: true, branchId });

/** The item as sold at its assigned branch: its own price and availability (or branch override if present). */
export function atBranch<T extends { pricePaise: number; available: boolean }>(
  item: T,
  _branch: { isMain: boolean },
  own?: { pricePaise: number | null; available: boolean } | null,
): T {
  return { ...item, pricePaise: own?.pricePaise ?? item.pricePaise, available: own?.available ?? item.available };
}

const offerDto = (o: Offer): OfferDto => ({
  id: o.id,
  branchId: o.branchId,
  name: o.name,
  type: o.type,
  value: o.value,
  itemId: o.itemId,
  categoryId: o.categoryId,
  startsAt: iso(o.startsAt),
  endsAt: iso(o.endsAt),
  active: o.active,
});

@Injectable()
export class MenuService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly uploads: UploadsService,
    private readonly branches: BranchesService,
  ) {}

  private loadCategories(onlyActive: boolean, branchId: string) {
    return this.prisma.category.findMany({
      where: { deletedAt: null, branchId, ...(onlyActive ? { active: true } : {}) },
      orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
      include: {
        items: {
          where: { deletedAt: null },
          orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
          include: { variants: { orderBy: [{ sortOrder: 'asc' }, { pricePaise: 'asc' }] } },
        },
      },
    });
  }

  /** Adds the live sale price (best offer) so menus can strike out the old price. */
  private async priced(cats: Awaited<ReturnType<MenuService['loadCategories']>>, branch: Branch) {
    const [offers, overrides] = await Promise.all([
      this.prisma.offer.findMany({ where: offersAt(branch.id) }),
      branch.isMain ? [] : this.prisma.branchMenuItem.findMany({ where: { branchId: branch.id } }),
    ]);
    const rules = offers.map(toOfferRule);
    const own = new Map(overrides.map((o) => [o.menuItemId, o]));
    const now = new Date();
    return cats.map((c) => ({
      ...this.catDto(c),
      items: c.items
        .filter((base) => base.branchId === branch.id)
        .map((base) => {
          const i = atBranch(base, branch, own.get(base.id));
          const best = bestOffer({ menuItemId: i.id, categoryId: i.categoryId, unitPricePaise: i.pricePaise }, rules, now);
          const on = best !== null && best.discountPerUnitPaise > 0;
          const dto = itemDto(i);
          const variants = (dto.variants ?? []).map((v) => {
            const vb = bestOffer({ menuItemId: i.id, categoryId: i.categoryId, unitPricePaise: v.pricePaise }, rules, now);
            const von = vb !== null && vb.discountPerUnitPaise > 0;
            return { ...v, offerPricePaise: von ? v.pricePaise - vb.discountPerUnitPaise : null };
          });
          return {
            ...dto,
            variants,
            mainPricePaise: null,
            offerPricePaise: on ? i.pricePaise - best.discountPerUnitPaise : null,
            offerName: on ? best.offer.name : null,
          };
        }),
    }));
  }

  /** Public menu: active categories with at least one item in this branch. */
  async publicMenu(branchCode?: string): Promise<PublicMenu> {
    const branch = await this.branches.byCode(branchCode);
    const categories = (await this.priced(await this.loadCategories(true, branch.id), branch)).filter((c) => c.items.length > 0);
    return { generatedAt: new Date().toISOString(), categories };
  }

  async adminMenu(branchId?: string): Promise<CategoryDto[]> {
    const branch = branchId ? await this.branches.get(branchId) : await this.branches.main();
    return this.priced(await this.loadCategories(false, branch.id), branch);
  }

  async listCategories(branchId?: string): Promise<Omit<CategoryDto, 'items'>[]> {
    const cats = await this.prisma.category.findMany({
      where: { deletedAt: null, ...(branchId ? { branchId } : {}) },
      orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
    });
    return cats.map((c) => this.catDto(c));
  }

  private catDto(c: Category): Omit<CategoryDto, 'items'> {
    return { id: c.id, branchId: c.branchId ?? null, name: c.name, sortOrder: c.sortOrder, active: c.active };
  }

  private async assertCategoryNameFree(name: string, branchId: string | null, exceptId?: string) {
    const clash = await this.prisma.category.findFirst({
      where: { deletedAt: null, branchId, name: { equals: name, mode: 'insensitive' }, ...(exceptId ? { NOT: { id: exceptId } } : {}) },
    });
    if (clash) throw appError(409, 'CONFLICT', 'A category with this name already exists in this branch', { fieldErrors: { name: ['Name already used'] } });
  }

  async createCategory(input: CategoryInput, actor: StaffPrincipal) {
    const branchId = actor.role === 'OWNER' ? (input.branchId ?? null) : branchScopeList(actor)![0]!;
    if (actor.role === 'OWNER' && branchId) await this.branches.get(branchId);
    await this.assertCategoryNameFree(input.name, branchId);
    const c = await this.prisma.category.create({ data: { ...input, branchId } });
    await this.audit.log(actor.id, 'category.create', 'Category', c.id, { name: c.name, branchId });
    return this.catDto(c);
  }

  async updateCategory(id: string, input: CategoryInput, actor: StaffPrincipal) {
    const before = await this.getCategory(id);
    if (actor.role !== 'OWNER') {
      if (!before.branchId) throw appError(403, 'FORBIDDEN', 'Only the owner can edit shared categories');
      assertBranchAccess(actor, before.branchId);
    }
    const branchId = actor.role === 'OWNER' ? (input.branchId ?? before.branchId) : before.branchId;
    if (actor.role === 'OWNER' && branchId) await this.branches.get(branchId);
    await this.assertCategoryNameFree(input.name, branchId, id);
    return this.catDto(await this.prisma.category.update({ where: { id }, data: { ...input, branchId } }));
  }

  async deleteCategory(id: string, actor: StaffPrincipal) {
    const before = await this.getCategory(id);
    if (actor.role !== 'OWNER') {
      if (!before.branchId) throw appError(403, 'FORBIDDEN', 'Only the owner can delete shared categories');
      assertBranchAccess(actor, before.branchId);
    }
    const live = await this.prisma.menuItem.count({ where: { categoryId: id, deletedAt: null } });
    if (live > 0) throw appError(409, 'CATEGORY_NOT_EMPTY', `Move or delete the ${live} item(s) in this category first`);
    await this.prisma.category.update({ where: { id }, data: { deletedAt: new Date(), active: false } });
    await this.prisma.offer.updateMany({ where: { categoryId: id }, data: { active: false } });
    await this.audit.log(actor.id, 'category.delete', 'Category', id);
  }

  private async getCategory(id: string) {
    const c = await this.prisma.category.findFirst({ where: { id, deletedAt: null } });
    if (!c) throw notFound('Category');
    return c;
  }

  private async getItem(id: string) {
    const i = await this.prisma.menuItem.findFirst({ where: { id, deletedAt: null } });
    if (!i) throw notFound('Menu item');
    return i;
  }

  async createItem(input: MenuItemInput, actor: StaffPrincipal) {
    const cat = await this.getCategory(input.categoryId);
    const branchId = actor.role === 'OWNER' ? (input.branchId ?? null) : branchScopeList(actor)![0]!;
    if (actor.role === 'OWNER' && branchId) await this.branches.get(branchId);
    if (cat.branchId !== branchId) {
      throw appError(403, 'FORBIDDEN', 'Choose a category belonging to this branch');
    }
    const variants = input.variants ?? [];
    const basePricePaise = variants.length > 0 ? Math.min(...variants.map((v) => v.pricePaise)) : input.pricePaise;
    const { variants: _v, ...itemFields } = input;
    const i = await this.prisma.menuItem.create({
      data: {
        ...itemFields,
        pricePaise: basePricePaise,
        branchId,
        imageUrl: input.imageUrl || null,
        ...(variants.length > 0
          ? {
              variants: {
                create: variants.map((v, idx) => ({
                  quantity: v.quantity,
                  unit: v.unit,
                  label: formatServingSize(v.quantity, v.unit),
                  pricePaise: v.pricePaise,
                  sortOrder: v.sortOrder ?? idx,
                  available: v.available ?? true,
                })),
              },
            }
          : {}),
      },
      include: { variants: { orderBy: [{ sortOrder: 'asc' }, { pricePaise: 'asc' }] } },
    });
    await this.audit.log(actor.id, 'menuItem.create', 'MenuItem', i.id, { pricePaise: i.pricePaise, branchId, variants: variants.length });
    return itemDto(i);
  }

  async updateItem(id: string, input: MenuItemInput, actor: StaffPrincipal) {
    const before = await this.getItem(id);
    if (actor.role !== 'OWNER') {
      if (!before.branchId) throw appError(403, 'FORBIDDEN', 'Only the owner can edit shared menu items');
      assertBranchAccess(actor, before.branchId);
    }
    const branchId = actor.role === 'OWNER' ? (input.branchId ?? null) : before.branchId;
    if (actor.role === 'OWNER' && branchId) await this.branches.get(branchId);
    const cat = await this.getCategory(input.categoryId);
    if (cat.branchId !== branchId) {
      throw appError(403, 'FORBIDDEN', 'Choose a category belonging to this branch');
    }
    const variants = input.variants ?? [];
    const basePricePaise = variants.length > 0 ? Math.min(...variants.map((v) => v.pricePaise)) : input.pricePaise;
    const { variants: _v, ...itemFields } = input;
    const i = await this.prisma.$transaction(async (tx) => {
      await tx.menuItemVariant.deleteMany({ where: { menuItemId: id } });
      return tx.menuItem.update({
        where: { id },
        data: {
          ...itemFields,
          pricePaise: basePricePaise,
          branchId,
          imageUrl: input.imageUrl || null,
          ...(variants.length > 0
            ? {
                variants: {
                  create: variants.map((v, idx) => ({
                    ...(v.id ? { id: v.id } : {}),
                    quantity: v.quantity,
                    unit: v.unit,
                    label: formatServingSize(v.quantity, v.unit),
                    pricePaise: v.pricePaise,
                    sortOrder: v.sortOrder ?? idx,
                    available: v.available ?? true,
                  })),
                },
              }
            : {}),
        },
        include: { variants: { orderBy: [{ sortOrder: 'asc' }, { pricePaise: 'asc' }] } },
      });
    });
    if (before.imageUrl && before.imageUrl !== i.imageUrl) await this.uploads.removeIfOwned(before.imageUrl);
    if (before.pricePaise !== i.pricePaise) {
      await this.audit.log(actor.id, 'menuItem.price', 'MenuItem', id, { from: before.pricePaise, to: i.pricePaise });
    }
    return itemDto(i);
  }

  /** Branch price; null goes back to the main price. The main branch's price is the item's own price. */
  async setBranchPrice(id: string, branchId: string, pricePaise: number | null, actorId: string) {
    const item = await this.getItem(id);
    if (item.branchId && item.branchId !== branchId) {
      throw appError(403, 'FORBIDDEN', 'This item belongs to another branch');
    }
    const b = await this.branches.get(branchId);
    if (b.isMain) throw appError(400, 'MAIN_BRANCH', 'Edit the item to change the main price');
    const key = { branchId_menuItemId: { branchId, menuItemId: id } };
    const before = await this.prisma.branchMenuItem.findUnique({ where: key });
    await this.prisma.branchMenuItem.upsert({ where: key, create: { branchId, menuItemId: id, pricePaise }, update: { pricePaise } });
    await this.audit.log(actorId, 'menuItem.branchPrice', 'MenuItem', id, { branch: b.code, from: before?.pricePaise ?? null, to: pricePaise });
    return { pricePaise };
  }

  async setAvailability(id: string, available: boolean, branchId?: string) {
    const item = await this.getItem(id);
    if (item.branchId && (!branchId || item.branchId !== branchId)) {
      throw appError(403, 'FORBIDDEN', 'This item belongs to another branch');
    }
    if (branchId) {
      const b = await this.branches.get(branchId);
      if (!b.isMain) {
        await this.prisma.branchMenuItem.upsert({
          where: { branchId_menuItemId: { branchId, menuItemId: id } },
          create: { branchId, menuItemId: id, available },
          update: { available },
        });
        return { ...itemDto(item), available };
      }
    }
    return itemDto(await this.prisma.menuItem.update({ where: { id }, data: { available } }));
  }

  async deleteItem(id: string, actor: StaffPrincipal) {
    const before = await this.getItem(id);
    if (actor.role !== 'OWNER') {
      if (!before.branchId) throw appError(403, 'FORBIDDEN', 'Only the owner can delete shared menu items');
      assertBranchAccess(actor, before.branchId);
    }
    await this.prisma.menuItem.update({ where: { id }, data: { deletedAt: new Date(), available: false, imageUrl: null } });
    await this.uploads.removeIfOwned(before.imageUrl);
    await this.prisma.offer.updateMany({ where: { itemId: id }, data: { active: false } });
    await this.audit.log(actor.id, 'menuItem.delete', 'MenuItem', id);
  }

  async assertMainAccess(actor: StaffPrincipal) {
    if (actor.role === 'OWNER') return;
    const main = await this.branches.main();
    if (!actor.branches.some((b) => b.id === main.id)) {
      throw appError(403, 'FORBIDDEN', 'Only the owner or main-branch manager can edit base menu items');
    }
  }

  async listOffers(branchIds?: string[]): Promise<OfferDto[]> {
    const where = branchIds ? { branchId: { in: branchIds } } : {};
    return (await this.prisma.offer.findMany({ where, orderBy: { createdAt: 'desc' } })).map(offerDto);
  }

  private async offerData(input: OfferInput, actor: StaffPrincipal) {
    if (actor.role !== 'OWNER') {
      if (!input.branchId) throw appError(403, 'FORBIDDEN', 'Choose one of your assigned branches');
      assertBranchAccess(actor, input.branchId);
    }
    if (input.itemId) {
      const item = await this.getItem(input.itemId);
      if (actor.role !== 'OWNER' && item.branchId && item.branchId !== input.branchId) {
        throw appError(403, 'FORBIDDEN', 'This item belongs to another branch');
      }
    }
    if (input.categoryId) await this.getCategory(input.categoryId);
    if (input.branchId) await this.branches.get(input.branchId);
    return {
      branchId: input.branchId || null,
      name: input.name,
      type: input.type,
      value: input.value,
      itemId: input.itemId || null,
      categoryId: input.categoryId || null,
      startsAt: input.startsAt ? new Date(input.startsAt) : null,
      endsAt: input.endsAt ? new Date(input.endsAt) : null,
      active: input.active,
    };
  }

  async createOffer(input: OfferInput, actor: StaffPrincipal) {
    const o = await this.prisma.offer.create({ data: await this.offerData(input, actor) });
    await this.audit.log(actor.id, 'offer.create', 'Offer', o.id, { type: o.type, value: o.value });
    return offerDto(o);
  }

  async updateOffer(id: string, input: OfferInput, actor: StaffPrincipal) {
    const existing = await this.prisma.offer.findUnique({ where: { id } });
    if (!existing) throw notFound('Offer');
    if (actor.role !== 'OWNER') {
      if (!existing.branchId) throw appError(403, 'FORBIDDEN', 'Only the owner can edit all-branch offers');
      assertBranchAccess(actor, existing.branchId);
    }
    const o = await this.prisma.offer.update({ where: { id }, data: await this.offerData(input, actor) });
    await this.audit.log(actor.id, 'offer.update', 'Offer', o.id, { type: o.type, value: o.value, active: o.active });
    return offerDto(o);
  }

  async deleteOffer(id: string, actor: StaffPrincipal) {
    const existing = await this.prisma.offer.findUnique({ where: { id } });
    if (!existing) throw notFound('Offer');
    if (actor.role !== 'OWNER') {
      if (!existing.branchId) throw appError(403, 'FORBIDDEN', 'Only the owner can delete all-branch offers');
      assertBranchAccess(actor, existing.branchId);
    }
    await this.prisma.offer.delete({ where: { id } });
    await this.audit.log(actor.id, 'offer.delete', 'Offer', id);
  }
}

@Controller()
export class MenuController {
  constructor(private readonly menu: MenuService) {}

  private resolveStaffBranch(s: StaffPrincipal, branchId?: string): string | undefined {
    if (s.role === 'OWNER') return branchId || undefined;
    const allowed = branchScopeList(s, branchId);
    return allowed?.[0];
  }

  // ----- Public -----
  @Get('menu')
  publicMenu(@Query('branch') branch?: string) {
    return this.menu.publicMenu(branch);
  }

  // ----- Admin: menu -----
  @Get('admin/menu')
  @UseGuards(StaffGuard)
  @Perm('menu.manage')
  adminMenu(@Query('branchId') branchId: string | undefined, @CurrentStaff() s: StaffPrincipal) {
    return this.menu.adminMenu(this.resolveStaffBranch(s, branchId));
  }

  @Get('admin/categories')
  @UseGuards(StaffGuard)
  @Perm('menu.edit')
  categories(@Query('branchId') branchId: string | undefined, @CurrentStaff() s: StaffPrincipal) {
    return this.menu.listCategories(this.resolveStaffBranch(s, branchId));
  }

  @Post('admin/categories')
  @UseGuards(StaffGuard)
  @Perm('menu.edit')
  createCategory(@Body(new ZodPipe(categorySchema)) b: CategoryInput, @CurrentStaff() s: StaffPrincipal) {
    return this.menu.createCategory(b, s);
  }

  @Put('admin/categories/:id')
  @UseGuards(StaffGuard)
  @Perm('menu.edit')
  updateCategory(@Param('id') id: string, @Body(new ZodPipe(categorySchema)) b: CategoryInput, @CurrentStaff() s: StaffPrincipal) {
    return this.menu.updateCategory(id, b, s);
  }

  @Delete('admin/categories/:id')
  @HttpCode(204)
  @UseGuards(StaffGuard)
  @Perm('menu.edit')
  deleteCategory(@Param('id') id: string, @CurrentStaff() s: StaffPrincipal) {
    return this.menu.deleteCategory(id, s);
  }

  @Post('admin/items')
  @UseGuards(StaffGuard)
  @Perm('menu.edit')
  createItem(@Body(new ZodPipe(menuItemSchema)) b: MenuItemInput, @CurrentStaff() s: StaffPrincipal) {
    return this.menu.createItem(b, s);
  }

  @Put('admin/items/:id')
  @UseGuards(StaffGuard)
  @Perm('menu.edit')
  updateItem(@Param('id') id: string, @Body(new ZodPipe(menuItemSchema)) b: MenuItemInput, @CurrentStaff() s: StaffPrincipal) {
    return this.menu.updateItem(id, b, s);
  }

  @Put('admin/items/:id/branch-price/:branchId')
  @UseGuards(StaffGuard)
  @Perm('menu.edit')
  branchPrice(@Param('id') id: string, @Param('branchId') branchId: string, @Body(new ZodPipe(branchPriceSchema)) b: { pricePaise: number | null }, @CurrentStaff() s: StaffPrincipal) {
    assertBranchAccess(s, branchId);
    return this.menu.setBranchPrice(id, branchId, b.pricePaise, s.id);
  }

  @Patch('admin/items/:id/availability')
  @UseGuards(StaffGuard)
  @Perm('menu.manage')
  setAvailability(@Param('id') id: string, @Query('branchId') branchId: string | undefined, @Body(new ZodPipe(availabilitySchema)) b: { available: boolean }, @CurrentStaff() s: StaffPrincipal) {
    return this.menu.setAvailability(id, b.available, this.resolveStaffBranch(s, branchId));
  }

  @Delete('admin/items/:id')
  @HttpCode(204)
  @UseGuards(StaffGuard)
  @Perm('menu.edit')
  deleteItem(@Param('id') id: string, @CurrentStaff() s: StaffPrincipal) {
    return this.menu.deleteItem(id, s);
  }

  @Get('admin/offers')
  @UseGuards(StaffGuard)
  @Perm('menu.edit')
  offers(@CurrentStaff() s: StaffPrincipal) {
    return this.menu.listOffers(branchScopeList(s));
  }

  @Post('admin/offers')
  @UseGuards(StaffGuard)
  @Perm('menu.edit')
  createOffer(@Body(new ZodPipe(offerSchema)) b: OfferInput, @CurrentStaff() s: StaffPrincipal) {
    return this.menu.createOffer(b, s);
  }

  @Put('admin/offers/:id')
  @UseGuards(StaffGuard)
  @Perm('menu.edit')
  updateOffer(@Param('id') id: string, @Body(new ZodPipe(offerSchema)) b: OfferInput, @CurrentStaff() s: StaffPrincipal) {
    return this.menu.updateOffer(id, b, s);
  }

  @Delete('admin/offers/:id')
  @HttpCode(204)
  @UseGuards(StaffGuard)
  @Perm('menu.edit')
  deleteOffer(@Param('id') id: string, @CurrentStaff() s: StaffPrincipal) {
    return this.menu.deleteOffer(id, s);
  }
}

@Module({ imports: [UploadsModule], providers: [MenuService], controllers: [MenuController], exports: [MenuService] })
export class MenuModule {}
