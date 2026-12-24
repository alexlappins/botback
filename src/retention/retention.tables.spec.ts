import { globSync, readFileSync } from 'node:fs';
import { KEEP, PURGE } from './retention.tables';

it('every table with a server id is either deleted or kept on purpose', () => {
  const missing: string[] = [];
  let seen = 0;
  for (const f of globSync('src/**/*.ts')) {
    for (const m of readFileSync(f, 'utf8').matchAll(/@Entity\((?:\{[^}]*?name:\s*)?'([a-z_]+)'[\s\S]*?(?=@Entity\(|$(?![\s\S]))/g)) {
      if (!/name: '(guild_id|server_id|installed_guild_id)'/.test(m[0])) continue;
      seen++;
      if (!(m[1] in PURGE) && !(m[1] in KEEP)) missing.push(m[1]);
    }
  }
  expect(seen).toBeGreaterThan(60);
  expect(missing).toEqual([]);
});
