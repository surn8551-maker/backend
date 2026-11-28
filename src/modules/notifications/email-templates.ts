import { formatINR } from '../../shared';

function esc(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export interface EmailContent {
  subject: string;
  text: string;
  html: string;
}

function wrapHtml(shopName: string, title: string, bodyHtml: string): string {
  return [
    '<!doctype html><html><body style="font-family:system-ui,-apple-system,sans-serif;background:#f7f7f8;margin:0;padding:24px;color:#18181b;">',
    '<div style="max-width:520px;margin:0 auto;background:#ffffff;border:1px solid #e4e4e7;border-radius:12px;padding:24px;">',
    `<p style="margin:0 0 8px;font-size:13px;color:#71717a;font-weight:600;">${esc(shopName)}</p>`,
    `<h1 style="margin:0 0 16px;font-size:20px;">${esc(title)}</h1>`,
    bodyHtml,
    '<hr style="border:0;border-top:1px solid #e4e4e7;margin:20px 0 12px;" />',
    `<p style="margin:0;font-size:12px;color:#71717a;">Automated message from ${esc(shopName)}.</p>`,
    '</div></body></html>',
  ].join('');
}

export function otpEmailTemplate(args: { shopName: string; code: string; expiresMinutes: number }): EmailContent {
  const subject = `${args.shopName} verification code: ${args.code}`;
  const text = `Your ${args.shopName} verification code is ${args.code}. It expires in ${args.expiresMinutes} minutes. Do not share this code with anyone.`;
  const html = wrapHtml(
    args.shopName,
    'Your verification code',
    `<p style="margin:0 0 12px;">Use this 6-digit code to verify your email address:</p>
     <p style="margin:0 0 16px;font-size:28px;font-weight:700;letter-spacing:4px;font-family:monospace;">${esc(args.code)}</p>
     <p style="margin:0;font-size:13px;color:#52525b;">This code expires in ${args.expiresMinutes} minutes. Never share it with anyone.</p>`,
  );
  return { subject, text, html };
}

export function paidOrderEmailTemplate(args: {
  shopName: string;
  branchName: string;
  orderNo: number;
  invoiceNumber: string;
  totalPaise: number;
  billUrl: string;
  items: { name: string; qty: number }[];
}): EmailContent {
  const total = formatINR(args.totalPaise);
  const itemLines = args.items.map((i) => `${i.qty} x ${i.name}`).join(', ');
  const subject = `${args.shopName}: Order #${args.orderNo} confirmed (${args.invoiceNumber})`;
  const text = `Thank you! Order #${args.orderNo} at ${args.branchName} is confirmed (${args.invoiceNumber}). Items: ${itemLines}. Total paid: ${total}. View bill: ${args.billUrl}`;
  const itemsHtml = args.items.map((i) => `<li>${i.qty} &times; ${esc(i.name)}</li>`).join('');
  const html = wrapHtml(
    args.shopName,
    `Order #${args.orderNo} confirmed`,
    `<p style="margin:0 0 12px;">Branch: <strong>${esc(args.branchName)}</strong> &middot; Bill: <strong>${esc(args.invoiceNumber)}</strong></p>
     <ul style="margin:0 0 14px;padding-left:18px;">${itemsHtml}</ul>
     <p style="margin:0 0 16px;font-size:16px;">Total paid: <strong>${esc(total)}</strong></p>
     <p style="margin:0;"><a href="${esc(args.billUrl)}" style="display:inline-block;background:#ea580c;color:#ffffff;text-decoration:none;padding:10px 16px;border-radius:8px;font-weight:600;">View Bill</a></p>`,
  );
  return { subject, text, html };
}

export function refundEmailTemplate(args: {
  shopName: string;
  branchName: string;
  orderNo: number;
  totalPaise: number;
  reason?: string | null;
}): EmailContent {
  const total = formatINR(args.totalPaise);
  const subject = `${args.shopName}: Refund recorded for Order #${args.orderNo}`;
  const text = `Order #${args.orderNo} at ${args.branchName} (${total}) has been marked as refunded.${args.reason ? ` Reason: ${args.reason}` : ''}`;
  const html = wrapHtml(
    args.shopName,
    `Order #${args.orderNo} refunded`,
    `<p style="margin:0 0 12px;">A refund of <strong>${esc(total)}</strong> has been recorded for Order #${args.orderNo} (${esc(args.branchName)}).</p>
     ${args.reason ? `<p style="margin:0;color:#52525b;">Reason: ${esc(args.reason)}</p>` : ''}`,
  );
  return { subject, text, html };
}

export function ownerPaymentAlertEmailTemplate(args: {
  shopName: string;
  branchName: string;
  orderNo: number;
  invoiceNumber: string;
  totalPaise: number;
  paymentMethod: string;
  orderType: string;
}): EmailContent {
  const total = formatINR(args.totalPaise);
  const subject = `[${args.branchName}] Payment received: #${args.orderNo} (${total})`;
  const text = `Payment received at ${args.branchName}: Order #${args.orderNo} (${args.orderType}), Invoice ${args.invoiceNumber}, ${total} via ${args.paymentMethod}.`;
  const html = wrapHtml(
    args.shopName,
    `Payment received · #${args.orderNo}`,
    `<p style="margin:0 0 8px;">Branch: <strong>${esc(args.branchName)}</strong></p>
     <p style="margin:0 0 8px;">Order Type: <strong>${esc(args.orderType)}</strong> &middot; Invoice: <strong>${esc(args.invoiceNumber)}</strong></p>
     <p style="margin:0;font-size:16px;">Amount: <strong>${esc(total)}</strong> (${esc(args.paymentMethod)})</p>`,
  );
  return { subject, text, html };
}
