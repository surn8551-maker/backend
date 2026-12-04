import { Body, Controller, Delete, Get, HttpCode, Module, Param, Post, Put, Query, UseGuards } from '@nestjs/common';
import {
  audienceFilterSchema,
  campaignSchema,
  connectionSchema,
  RECIPIENT_STATUSES,
  scheduleCampaignSchema,
  selectedTemplatesSchema,
  testSendSchema,
  type AudienceFilter,
  type CampaignInput,
  type ConnectionInput,
  type SelectedTemplatesInput,
} from '../../shared';
import { z } from 'zod';
import { PrismaService } from '../../prisma/prisma.service';
import { CurrentStaff, isDeveloperAccount, Perm, StaffGuard, type StaffPrincipal } from '../../common/auth';
import { appError } from '../../common/errors';
import { ZodPipe } from '../../common/zod.pipe';
import { AudienceService } from './audience.service';
import { CampaignsService } from './campaigns.service';
import { ConnectionService } from './connection.service';
import { ApiKeyGuard, ApiKeysController, IntegrationApiController } from './integrations';

const recipientsQuery = z.object({
  status: z.enum(RECIPIENT_STATUSES).optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(50),
});

@Controller('admin/marketing')
@UseGuards(StaffGuard)
@Perm('marketing.manage')
export class MarketingController {
  constructor(
    private readonly connection: ConnectionService,
    private readonly audience: AudienceService,
    private readonly campaigns: CampaignsService,
    private readonly prisma: PrismaService,
  ) {}

  @Get('summary')
  async summary() {
    const [customers, optedIn, optedOut] = await Promise.all([
      this.prisma.customer.count(),
      this.prisma.customer.count({ where: { marketingOptIn: true, marketingOptOutAt: null } }),
      this.prisma.customer.count({ where: { marketingOptOutAt: { not: null } } }),
    ]);
    return { customers, optedIn, optedOut, connection: await this.connection.get() };
  }

  // ----- Connection -----
  @Get('connection')
  getConnection() {
    return this.connection.get();
  }

  @Get('developer/logs')
  @Perm('integrations.manage')
  getDeveloperLogs(@CurrentStaff() s: StaffPrincipal) {
    if (!isDeveloperAccount(s)) throw appError(403, 'FORBIDDEN', 'Developer account required');
    return this.connection.getDeveloperLogs();
  }

  @Put('connection')
  saveConnection(@Body(new ZodPipe(connectionSchema)) b: ConnectionInput, @CurrentStaff() s: StaffPrincipal) {
    return this.connection.save(b, s.id);
  }

  @Post('connection/test')
  @HttpCode(200)
  testConnection(@CurrentStaff() s: StaffPrincipal) {
    return this.connection.test(s.id);
  }

  @Get('templates')
  templates() {
    return this.connection.templates();
  }

  @Put('connection/templates')
  saveTemplates(@Body(new ZodPipe(selectedTemplatesSchema)) b: SelectedTemplatesInput, @CurrentStaff() s: StaffPrincipal) {
    return this.connection.saveTemplates(b, s.id);
  }

  // ----- Audience -----
  @Post('audience/preview')
  @HttpCode(200)
  preview(@Body(new ZodPipe(audienceFilterSchema)) b: AudienceFilter) {
    return this.audience.preview(b);
  }

  // ----- Campaigns -----
  @Get('campaigns')
  list() {
    return this.campaigns.list();
  }

  @Post('campaigns')
  create(@Body(new ZodPipe(campaignSchema)) b: CampaignInput, @CurrentStaff() s: StaffPrincipal) {
    return this.campaigns.create(b, s.id);
  }

  @Get('campaigns/:id')
  get(@Param('id') id: string) {
    return this.campaigns.get(id);
  }

  @Put('campaigns/:id')
  update(@Param('id') id: string, @Body(new ZodPipe(campaignSchema)) b: CampaignInput, @CurrentStaff() s: StaffPrincipal) {
    return this.campaigns.update(id, b, s.id);
  }

  @Delete('campaigns/:id')
  @HttpCode(204)
  remove(@Param('id') id: string, @CurrentStaff() s: StaffPrincipal) {
    return this.campaigns.remove(id, s.id);
  }

  @Get('campaigns/:id/recipients')
  recipients(@Param('id') id: string, @Query(new ZodPipe(recipientsQuery)) q: z.infer<typeof recipientsQuery>) {
    return this.campaigns.recipients(id, q.status, q.page, q.pageSize);
  }

  @Post('campaigns/:id/test')
  @HttpCode(200)
  test(@Param('id') id: string, @Body(new ZodPipe(testSendSchema)) b: { phone: string }, @CurrentStaff() s: StaffPrincipal) {
    return this.campaigns.testSend(id, b.phone, s.id);
  }

  @Post('campaigns/:id/schedule')
  @HttpCode(200)
  schedule(@Param('id') id: string, @Body(new ZodPipe(scheduleCampaignSchema)) b: z.infer<typeof scheduleCampaignSchema>, @CurrentStaff() s: StaffPrincipal) {
    return this.campaigns.schedule(id, b.scheduledAt, s.id);
  }

  @Post('campaigns/:id/pause')
  @HttpCode(200)
  pause(@Param('id') id: string, @CurrentStaff() s: StaffPrincipal) {
    return this.campaigns.pause(id, s.id);
  }

  @Post('campaigns/:id/resume')
  @HttpCode(200)
  resume(@Param('id') id: string, @CurrentStaff() s: StaffPrincipal) {
    return this.campaigns.resume(id, s.id);
  }

  @Post('campaigns/:id/cancel')
  @HttpCode(200)
  cancel(@Param('id') id: string, @CurrentStaff() s: StaffPrincipal) {
    return this.campaigns.cancel(id, s.id);
  }

  @Post('campaigns/:id/retry-failed')
  @HttpCode(200)
  retry(@Param('id') id: string, @CurrentStaff() s: StaffPrincipal) {
    return this.campaigns.retryFailed(id, s.id);
  }
}

@Module({
  providers: [ConnectionService, AudienceService, CampaignsService, ApiKeyGuard],
  controllers: [MarketingController, ApiKeysController, IntegrationApiController],
  exports: [ConnectionService],
})
export class MarketingModule {}
