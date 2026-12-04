import { Body, Controller, Get, Query, Global, Injectable, Module, Put, UseGuards } from '@nestjs/common';
import type { Branch, Settings as SettingsRow } from '@prisma/client';
import { gstSwitchSchema, settingsSchema, type PublicSettings, type Settings, type SettingsInput } from '../../shared';
import { PrismaService } from '../../prisma/prisma.service';
import { AuditService } from '../../common/audit.service';
import { branchScopeList, CurrentStaff, Perm, StaffGuard, type StaffPrincipal } from '../../common/auth';
import { appError } from '../../common/errors';
import { ZodPipe } from '../../common/zod.pipe';
import { BranchesService } from '../branches/branches';
import { config } from '../../config';

@Injectable()
export class SettingsService {
  constructor(private readonly prisma: PrismaService, private readonly audit: AuditService, private readonly branches: BranchesService) {}

  async getRow(): Promise<SettingsRow> {
    return this.prisma.settings.upsert({ where: { id: 1 }, update: {}, create: { id: 1, shopName: 'Lakhan Food Corner' } });
  }

  async get(): Promise<Settings> {
    return this.forBranch(await this.branches.main());
  }

  /** Shop details as printed on this branch's bills. The main branch uses the shop settings. */
  async forBranch(b: Branch): Promise<Settings> {
    const s = await this.getRow();
    return {
      branch: { id: b.id, code: b.code, name: b.name, active: b.active, isMain: b.isMain },
      shopName: s.shopName,
      address: b.isMain ? s.address : b.address,
      phone: b.isMain ? s.phone : b.phone,
      gstin: b.isMain ? s.gstin : b.gstin ?? s.gstin,
      fssaiNo: b.isMain ? s.fssaiNo : b.fssaiNo,
      gstEnabled: b.gstEnabled,
      gstRateBp: s.gstRateBp,
      allowNonGstBill: s.allowNonGstBill,
      sacCode: s.sacCode,
      billFooter: s.billFooter,
      paymentMode: config.PAYMENT_PROVIDER,
    };
  }

  async getPublic(branchCode?: string): Promise<PublicSettings> {
    const { sacCode: _sac, billFooter: _footer, ...pub } = await this.forBranch(await this.branches.byCode(branchCode));
    return pub;
  }

  async update(input: SettingsInput, actorId: string): Promise<Settings> {
    const before = await this.getRow();
    // GST on/off belongs to each branch (setGst).
    const { gstEnabled: _gst, ...rest } = input;
    const data = { ...rest, gstin: input.gstin || null, fssaiNo: input.fssaiNo || null, updatedById: actorId };
    if (!data.gstin && data.gstRateBp > 0) {
      const gstBranchesWithoutOwnGstin = await this.prisma.branch.count({
        where: { gstEnabled: true, OR: [{ gstin: null }, { gstin: '' }] },
      });
      if (gstBranchesWithoutOwnGstin > 0) {
        throw appError(400, 'VALIDATION', 'Shop GSTIN is required while GST billing is enabled', {
          fieldErrors: { gstin: ['Required while GST billing is enabled'] },
        });
      }
    }
    await this.prisma.$transaction(async (tx) => {
      await tx.settings.update({ where: { id: 1 }, data });
      await this.audit.log(actorId, 'settings.update', 'Settings', '1', {
        before: { shopName: before.shopName, gstRateBp: before.gstRateBp, allowNonGstBill: before.allowNonGstBill, gstin: before.gstin },
        after: { shopName: data.shopName, gstRateBp: data.gstRateBp, allowNonGstBill: data.allowNonGstBill, gstin: data.gstin },
      }, tx);
    });
    return this.get();
  }

  /** One-tap switch from the admin screen: GST invoices on/off for all new orders. */
  async setGst(gstEnabled: boolean, actorId: string, branchId?: string): Promise<{ branchId: string; gstEnabled: boolean }> {
    const before = branchId ? await this.branches.get(branchId) : await this.branches.main();
    if (gstEnabled) {
      const s = await this.getRow();
      const effectiveGstin = before.isMain ? s.gstin : (before.gstin ?? s.gstin);
      if (s.gstRateBp > 0 && !effectiveGstin) {
        throw appError(400, 'GSTIN_REQUIRED', 'Enter a valid Shop or Branch GSTIN before enabling GST billing');
      }
    }
    if (before.gstEnabled !== gstEnabled) {
      await this.prisma.$transaction(async (tx) => {
        await tx.branch.update({ where: { id: before.id }, data: { gstEnabled } });
        await this.audit.log(actorId, 'settings.gst_switch', 'Branch', before.id, { before: before.gstEnabled, after: gstEnabled }, tx);
      });
    }
    return { branchId: before.id, gstEnabled };
  }
}

@Controller()
export class SettingsController {
  constructor(private readonly settings: SettingsService) {}

  @Get('settings/public')
  getPublic(@Query('branch') branch?: string) {
    return this.settings.getPublic(branch);
  }

  @Get('admin/settings')
  @UseGuards(StaffGuard)
  @Perm('settings.manage')
  get() {
    return this.settings.get();
  }

  @Put('admin/settings')
  @UseGuards(StaffGuard)
  @Perm('settings.manage')
  update(@Body(new ZodPipe(settingsSchema)) body: SettingsInput, @CurrentStaff() staff: StaffPrincipal) {
    return this.settings.update(body, staff.id);
  }

  @Put('admin/settings/gst')
  @UseGuards(StaffGuard)
  @Perm('settings.manage', 'menu.manage')
  setGst(@Body(new ZodPipe(gstSwitchSchema)) body: { gstEnabled: boolean; branchId?: string }, @CurrentStaff() staff: StaffPrincipal) {
    const targetBranchId = staff.role === 'OWNER' ? body.branchId : branchScopeList(staff, body.branchId)![0];
    return this.settings.setGst(body.gstEnabled, staff.id, targetBranchId);
  }
}

@Global()
@Module({ providers: [SettingsService], controllers: [SettingsController], exports: [SettingsService] })
export class SettingsModule {}
