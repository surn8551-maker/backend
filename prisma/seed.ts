/**
 * Idempotent local seed: settings, payroll policy, owner login, sample menu and tables.
 * Run with `npm run db:seed -w @lfc/api`. Safe to re-run; it never overwrites existing data.
 */
import { PrismaClient } from '@prisma/client';
import { randomBytes } from 'node:crypto';
import { hashPassword } from '../src/common/password';

try {
  process.loadEnvFile?.();
} catch {
  /* env provided externally */
}

const prisma = new PrismaClient();

const MENU: Record<string, [name: string, rupees: number, veg: boolean, desc?: string][]> = {
  Starters: [
    ['Paneer Tikka', 240, true, 'Char-grilled cottage cheese, mint chutney'],
    ['Veg Spring Roll', 160, true],
    ['Chicken 65', 260, false, 'Spicy fried chicken, curry leaves'],
  ],
  'Main Course': [
    ['Dal Makhani', 220, true],
    ['Paneer Butter Masala', 260, true],
    ['Butter Chicken', 320, false],
  ],
  'Breads & Rice': [
    ['Butter Naan', 50, true],
    ['Tandoori Roti', 30, true],
    ['Jeera Rice', 140, true],
  ],
  Beverages: [
    ['Masala Chai', 30, true],
    ['Sweet Lassi', 80, true],
    ['Fresh Lime Soda', 70, true],
  ],
};

async function main() {
  await prisma.settings.upsert({ where: { id: 1 }, update: {}, create: { id: 1, shopName: 'Lakhan Food Corner', gstEnabled: true, gstRateBp: 500, allowNonGstBill: true } });
  await prisma.payrollPolicy.upsert({ where: { id: 1 }, update: {}, create: { id: 1 } });

  const username = (process.env.SEED_OWNER_USERNAME ?? 'owner').toLowerCase();
  const password = process.env.SEED_OWNER_PASSWORD;
  if (!password || password.length < 8) throw new Error('Set SEED_OWNER_PASSWORD (min 8 chars) in apps/api/.env');
  const owner = await prisma.employee.findUnique({ where: { username } });
  if (!owner) {
    await prisma.employee.create({
      data: { name: 'Owner', role: 'OWNER', username, passwordHash: await hashPassword(password), joinDate: new Date().toISOString().slice(0, 10) },
    });
    console.log(`Created owner login "${username}" (password from SEED_OWNER_PASSWORD). Change it after first login.`);
  }

  if ((await prisma.category.count()) === 0) {
    let order = 0;
    for (const [cat, items] of Object.entries(MENU)) {
      await prisma.category.create({
        data: {
          name: cat,
          sortOrder: order++,
          items: { create: items.map(([name, rupees, isVeg, description], i) => ({ name, pricePaise: rupees * 100, isVeg, description, sortOrder: i })) },
        },
      });
    }
    console.log('Created sample menu.');
  }

  if ((await prisma.diningTable.count()) === 0) {
    for (let i = 1; i <= 6; i++) {
      await prisma.diningTable.create({ data: { label: `T${i}`, token: randomBytes(16).toString('base64url') } });
    }
    console.log('Created tables T1–T6.');
  }
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());
