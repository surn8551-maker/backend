import { z } from 'zod';

export const PRINTER_CONNECTION_TYPES = ['BROWSER', 'USB', 'LAN', 'BLUETOOTH'] as const;
export type PrinterConnectionType = (typeof PRINTER_CONNECTION_TYPES)[number];

export const PRINTER_TRANSPORTS = ['BROWSER_DIALOG', 'RAWBT', 'LOCAL_CONNECTOR'] as const;
export type PrinterTransport = (typeof PRINTER_TRANSPORTS)[number];

export const PRINTER_STATUSES = ['UNKNOWN', 'ONLINE', 'OFFLINE', 'ERROR'] as const;
export type PrinterStatus = (typeof PRINTER_STATUSES)[number];

export const PRINT_JOB_STATUSES = ['PENDING', 'CLAIMED', 'PRINTED', 'FAILED'] as const;
export type PrintJobStatus = (typeof PRINT_JOB_STATUSES)[number];

export const PAPER_PRESETS = ['58MM', '76MM', '80MM', '112MM', 'A4', 'CUSTOM'] as const;
export type PaperPreset = (typeof PAPER_PRESETS)[number];

export interface PaperPresetDef {
  id: PaperPreset;
  label: string;
  paperWidthMm: number;
  printableWidthMm: number;
  escposSupported: boolean;
}

export const PAPER_PRESET_DEFS: Record<PaperPreset, PaperPresetDef> = {
  '58MM': { id: '58MM', label: '58 mm Thermal', paperWidthMm: 58, printableWidthMm: 48, escposSupported: true },
  '76MM': { id: '76MM', label: '76 mm Impact / Thermal', paperWidthMm: 76, printableWidthMm: 64, escposSupported: true },
  '80MM': { id: '80MM', label: '80 mm Thermal', paperWidthMm: 80, printableWidthMm: 72, escposSupported: true },
  '112MM': { id: '112MM', label: '112 mm Wide Thermal', paperWidthMm: 112, printableWidthMm: 104, escposSupported: true },
  A4: { id: 'A4', label: 'A4 Document (210 mm)', paperWidthMm: 210, printableWidthMm: 190, escposSupported: false },
  CUSTOM: { id: 'CUSTOM', label: 'Custom Size (mm)', paperWidthMm: 80, printableWidthMm: 72, escposSupported: true },
};

export function inferPaperPreset(paperWidth: number, printableWidthMm?: number | null): PaperPreset {
  for (const id of ['58MM', '76MM', '80MM', '112MM', 'A4'] as const) {
    const def = PAPER_PRESET_DEFS[id];
    if (def.paperWidthMm === paperWidth && (!printableWidthMm || def.printableWidthMm === printableWidthMm)) {
      return id;
    }
  }
  return 'CUSTOM';
}

export function defaultPrintableWidth(paperWidth: number): number {
  const preset = inferPaperPreset(paperWidth);
  if (preset !== 'CUSTOM') return PAPER_PRESET_DEFS[preset].printableWidthMm;
  return Math.max(32, Math.min(paperWidth, paperWidth - Math.max(4, Math.round(paperWidth * 0.1))));
}

export const branchPrinterConfigSchema = z
  .object({
    name: z.string().trim().min(1, 'Printer name is required').max(80).default('Kitchen Printer'),
    enabled: z.boolean().default(false),
    connectionType: z.enum(PRINTER_CONNECTION_TYPES).default('BROWSER'),
    transport: z.enum(PRINTER_TRANSPORTS).default('BROWSER_DIALOG'),
    connectorUrl: z.string().trim().max(300).optional().default(''),
    /** Empty string keeps any existing encrypted token. */
    connectorToken: z.string().trim().max(500).optional().default(''),
    lanHost: z.string().trim().max(120).optional().default(''),
    lanPort: z.coerce.number().int().min(1).max(65535).default(9100),
    deviceName: z.string().trim().max(120).optional().default(''),
    paperPreset: z.enum(PAPER_PRESETS).default('80MM'),
    paperWidth: z.coerce.number().int().min(40, 'Paper width must be at least 40 mm').max(250, 'Paper width cannot exceed 250 mm').default(80),
    printableWidthMm: z.coerce.number().int().min(32, 'Printable width must be at least 32 mm').max(240, 'Printable width cannot exceed 240 mm').default(72),
    autoPrintKot: z.boolean().default(true),
  })
  .superRefine((v, ctx) => {
    if (v.printableWidthMm > v.paperWidth) {
      ctx.addIssue({
        code: 'custom',
        path: ['printableWidthMm'],
        message: 'Printable width cannot exceed total paper width',
      });
    }
    const isEscPos = v.transport === 'RAWBT' || v.transport === 'LOCAL_CONNECTOR';
    if (isEscPos && (v.paperPreset === 'A4' || v.paperWidth > 120 || v.printableWidthMm > 112)) {
      ctx.addIssue({
        code: 'custom',
        path: ['paperPreset'],
        message: 'A4 and wide document sizes (>120 mm) require Browser Print Dialog, not ESC/POS thermal mode',
      });
    }
    if (v.paperPreset === 'A4' && v.connectionType !== 'BROWSER') {
      ctx.addIssue({
        code: 'custom',
        path: ['connectionType'],
        message: 'A4 documents require a Browser / system document printer',
      });
    }
    if (v.connectionType === 'BROWSER' && v.transport !== 'BROWSER_DIALOG') {
      ctx.addIssue({
        code: 'custom',
        path: ['transport'],
        message: 'Browser connection type must use Browser Print Dialog transport',
      });
    }
    if (v.transport === 'LOCAL_CONNECTOR') {
      if (v.connectionType === 'BROWSER') {
        ctx.addIssue({
          code: 'custom',
          path: ['connectionType'],
          message: 'Select USB, LAN, or Bluetooth when using Local Connector',
        });
      }
      if (!v.connectorUrl) {
        ctx.addIssue({
          code: 'custom',
          path: ['connectorUrl'],
          message: 'Local Connector URL is required (e.g. http://127.0.0.1:9100)',
        });
      } else {
        try {
          const u = new URL(v.connectorUrl);
          if (u.protocol !== 'http:' && u.protocol !== 'https:') {
            ctx.addIssue({ code: 'custom', path: ['connectorUrl'], message: 'Connector URL must use http:// or https://' });
          }
        } catch {
          ctx.addIssue({ code: 'custom', path: ['connectorUrl'], message: 'Enter a valid Local Connector URL' });
        }
      }
      if (v.connectionType === 'LAN' && !v.lanHost) {
        ctx.addIssue({
          code: 'custom',
          path: ['lanHost'],
          message: 'Printer IP / hostname is required for LAN Local Connector',
        });
      }
      if ((v.connectionType === 'USB' || v.connectionType === 'BLUETOOTH') && !v.deviceName) {
        ctx.addIssue({
          code: 'custom',
          path: ['deviceName'],
          message: `Device name / address is required for ${v.connectionType} Local Connector`,
        });
      }
    }
  });

export type BranchPrinterConfigInput = z.infer<typeof branchPrinterConfigSchema>;

export const printerHeartbeatSchema = z.object({
  status: z.enum(PRINTER_STATUSES),
  lastError: z.string().trim().max(300).nullable().optional(),
});
export type PrinterHeartbeatInput = z.infer<typeof printerHeartbeatSchema>;

export const printJobClaimSchema = z.object({
  deviceName: z.string().trim().max(80).optional(),
});

export const printJobFailSchema = z.object({
  error: z.string().trim().min(1).max(300),
});

export interface BranchPrinterDto {
  id: string;
  branchId: string;
  branchCode: string;
  branchName: string;
  name: string;
  enabled: boolean;
  connectionType: PrinterConnectionType;
  transport: PrinterTransport;
  connectorUrl: string;
  hasConnectorToken: boolean;
  lanHost: string;
  lanPort: number;
  deviceName: string;
  paperPreset: PaperPreset;
  paperWidth: number;
  printableWidthMm: number;
  autoPrintKot: boolean;
  status: PrinterStatus;
  lastSeenAt: string | null;
  lastTestAt: string | null;
  lastTestOk: boolean | null;
  lastError: string | null;
  updatedAt: string;
}

export interface PrintJobDto {
  id: string;
  orderId: string | null;
  orderNo: number | null;
  branchId: string;
  kind: 'KOT' | 'TEST_KOT';
  status: PrintJobStatus;
  attempts: number;
  claimedByDevice: string | null;
  claimedAt: string | null;
  printedAt: string | null;
  failedAt: string | null;
  lastError: string | null;
  createdAt: string;
}

export interface PrintersOverviewDto {
  printers: BranchPrinterDto[];
  recentJobs: PrintJobDto[];
}
