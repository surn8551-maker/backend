/** All money is stored and calculated as integer paise to avoid floating point errors. */

const inr = new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR' });

export function formatINR(paise: number): string {
  return inr.format(paise / 100);
}

export function rupeesToPaise(rupees: number): number {
  return Math.round(rupees * 100);
}

export function paiseToRupees(paise: number): number {
  return paise / 100;
}

/** GST rate is stored in basis points: 500 = 5.00 %. */
export function formatRateBp(bp: number): string {
  return `${Number((bp / 100).toFixed(2))}%`; // 500 → 5%, 250 → 2.5%, 1225 → 12.25%
}
