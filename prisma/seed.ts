/**
 * Idempotent system bootstrap: initial settings, payroll policy, and owner login.
 * Run with `npm run db:seed --prefix backend`. Safe to re-run; it never overwrites existing data.
 */
import { PrismaClient } from '@prisma/client';
import { hashPassword } from '../src/common/password';

try {
  process.loadEnvFile?.();
} catch {
  /* env provided externally */
}

const prisma = new PrismaClient();

async function main() {
  await prisma.settings.upsert({ where: { id: 1 }, update: {}, create: { id: 1, shopName: 'Lakhan Food Corner', gstEnabled: true, gstRateBp: 500, allowNonGstBill: true } });
  await prisma.payrollPolicy.upsert({ where: { id: 1 }, update: {}, create: { id: 1 } });

  const username = (process.env.SEED_OWNER_USERNAME ?? 'owner').toLowerCase();
  const password = process.env.SEED_OWNER_PASSWORD;
  if (!password || password.length < 8) throw new Error('Set SEED_OWNER_PASSWORD (min 8 chars) in backend/.env');
  const owner = await prisma.employee.findUnique({ where: { username } });
  if (!owner) {
    await prisma.employee.create({
      data: { name: 'Owner', role: 'OWNER', username, passwordHash: await hashPassword(password), joinDate: new Date().toISOString().slice(0, 10) },
    });
    console.log(`Created owner login "${username}" (password from SEED_OWNER_PASSWORD). Change it after first login.`);
  }

  const adminUsername = process.env.SEED_ADMIN_USERNAME?.trim().toLowerCase();
  const adminPassword = process.env.SEED_ADMIN_PASSWORD;
  if (adminUsername && adminPassword) {
    if (adminPassword.length < 8) throw new Error('SEED_ADMIN_PASSWORD must be at least 8 characters');
    const existingAdmin = await prisma.employee.findUnique({ where: { username: adminUsername } });
    if (!existingAdmin) {
      const adminName = process.env.SEED_ADMIN_NAME?.trim() || 'Admin';
      await prisma.employee.create({
        data: { name: adminName, role: 'OWNER', username: adminUsername, passwordHash: await hashPassword(adminPassword), joinDate: new Date().toISOString().slice(0, 10) },
      });
      console.log(`Created additional owner login "${adminUsername}" (password from SEED_ADMIN_PASSWORD).`);
    }
  }
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());
