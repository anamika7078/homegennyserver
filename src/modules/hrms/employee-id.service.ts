import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { HrmsSettingsService } from './hrms-settings.service';

/**
 * HRMS P1 employee ID (HRMS-009): <prefix><number>, the prefix by kind of
 * category (HG-FLD- / HG-OFF- by default), the number from a counter that
 * only goes up, so an ID is never reused, even after an exit or a delete.
 * IDs issued before P1 (name-based, e.g. ANAMIKA001) are left as they are and
 * no longer change when the name does.
 */
@Injectable()
export class EmployeeIdService {
  constructor(private readonly prisma: PrismaService, private readonly settings: HrmsSettingsService) {}

  async next(kind: 'FIELD' | 'OFFICE'): Promise<string> {
    const { employee_id_format: f } = await this.settings.get();
    const prefix = f[kind];
    for (let i = 0; i < 50; i++) {
      const [row] = await this.prisma.$queryRawUnsafe<{ n: number }[]>(
        `INSERT INTO employee_id_sequences (prefix, next_value, updated_at)
         VALUES ($1, (SELECT COALESCE(MAX(NULLIF(REGEXP_REPLACE(SUBSTRING(employee_id FROM LENGTH($1) + 1), '[^0-9]', '', 'g'), '')::bigint), 0) + 2
                        FROM employees WHERE employee_id LIKE $1 || '%'), NOW())
         ON CONFLICT (prefix) DO UPDATE SET next_value = employee_id_sequences.next_value + 1, updated_at = NOW()
         RETURNING (next_value - 1)::int AS n`,
        prefix,
      );
      const id = `${prefix}${String(row.n).padStart(f.pad, '0')}`;
      const taken = await this.prisma.employee.findFirst({ where: { employeeId: id }, select: { id: true } });
      if (!taken) return id;
    }
    throw new Error(`Could not find a free employee ID for ${prefix}`);
  }
}
