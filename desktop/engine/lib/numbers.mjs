import Decimal from 'decimal.js';
export const D = Decimal.clone({precision: 40, rounding: Decimal.ROUND_HALF_EVEN});
export const ROUND = 10000;
export const pos = value => Number.isFinite(value) && value > 0;
export const finite = value => value !== null && value !== undefined && value !== '' && Number.isFinite(+value);
export const mul = (a,b) => new D(a).times(b).toNumber();
export const add = (a,b) => new D(a).plus(b).toNumber();
export const sub = (a,b) => new D(a).minus(b).toNumber();
export const div = (a,b) => new D(a).div(b).toNumber();
export const floorStep = (n,s) => new D(n).div(s).floor().times(s).toNumber();
export const ceilStep = (n,s) => new D(n).div(s).ceil().times(s).toNumber();
export function commonStep(a,b) {
  if (!pos(a) || !pos(b)) throw new Error('数量步长无效');
  const digits = Math.max(new D(a).dp(), new D(b).dp());
  const scale = new D(10).pow(digits);
  const x = BigInt(scale.mul(a).toFixed(0)), y = BigInt(scale.mul(b).toFixed(0));
  let p=x, q=y;
  while(q) [p,q] = [q,p%q];
  return new D((x / p * y).toString()).div(scale).toNumber();
}
export function intervalMs(s) {
  const m = String(s).match(/^(\d+(?:\.\d+)?)([smhd])$/);
  if (!m) return null;
  const v = +m[1]*({s:1000,m:60000,h:3600000,d:86400000})[m[2]];
  return pos(v) ? v : null;
}
export const uid = (venue,symbol) => venue+'|'+symbol;
export const pretty = x => Number(Number(x).toPrecision(10));
