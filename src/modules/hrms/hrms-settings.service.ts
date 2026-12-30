import { BadRequestException, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';

export interface EmployeeIdFormat { FIELD: string; OFFICE: string; pad: number }
export interface HrmsSettings { employee_maker_checker: boolean; employee_id_format: EmployeeIdFormat }

const DEFAULTS: HrmsSettings = {
  employee_maker_checker: false,
  employee_id_format: { FIELD: 'HG-FLD-', OFFICE: 'HG-OFF-', pad: 4 },
};
const KEYS = { employee_maker_checker: 'hrms.employee_maker_checker', employee_id_format: 'hrms.employee_id_format' } as const;
const PREFIX = /^[A-Z0-9-]{1,12}$/;

/** HRMS P1 settings (HR → Settings): maker-checker and the employee ID format. */
@Injectable()
export class HrmsSettingsService {
  constructor(private readonly prisma: PrismaService, private readonly audit: AuditService) {}

  async get(): Promise<HrmsSettings> {
    const rows = await this.prisma.systemSetting.findMany({ where: { key: { in: Object.values(KEYS) } } });
    const v = (k: string) => rows.find((r) => r.key === k)?.value;
    const mc = v(KEYS.employee_maker_checker);
    const f = v(KEYS.employee_id_format) as Partial<EmployeeIdFormat> | undefined;
    return {
      employee_maker_checker: mc === true || mc === 'true',
      employee_id_format: {
        FIELD: typeof f?.FIELD === 'string' && PREFIX.test(f.FIELD) ? f.FIELD : DEFAULTS.employee_id_format.FIELD,
        OFFICE: typeof f?.OFFICE === 'string' && PREFIX.test(f.OFFICE) ? f.OFFICE : DEFAULTS.employee_id_format.OFFICE,
        pad: Number.isInteger(f?.pad) && (f!.pad as number) >= 3 && (f!.pad as number) <= 8 ? (f!.pad as number) : DEFAULTS.employee_id_format.pad,
      },
    };
  }

  async update(actor: { id: string }, body: Record<string, unknown>) {
    const reason = String(body?.reason ?? '').trim();
    if (reason.length < 5) throw new BadRequestException('Write a reason for this change (at least 5 characters).');
    const before = await this.get();
    const next: HrmsSettings = { ...before, employee_id_format: { ...before.employee_id_format } };
    if (body.employee_maker_checker !== undefined) {
      if (typeof body.employee_maker_checker !== 'boolean') throw new BadRequestException('employee_maker_checker must be true or false.');
      next.employee_maker_checker = body.employee_maker_checker;
    }
    if (body.employee_id_format !== undefined) {
      const f = body.employee_id_format as Partial<EmployeeIdFormat>;
      for (const k of ['FIELD', 'OFFICE'] as const) {
        if (f?.[k] !== undefined) {
          const p = String(f[k]).toUpperCase();
          if (!PREFIX.test(p)) throw new BadRequestException(`${k} prefix: 1–12 characters of A–Z, 0–9 and -.`);
          next.employee_id_format[k] = p;
        }
      }
      if (next.employee_id_format.FIELD === next.employee_id_format.OFFICE) throw new BadRequestException('Field and office prefixes must differ.');
      if (f?.pad !== undefined) {
        const pad = Number(f.pad);
        if (!Number.isInteger(pad) || pad < 3 || pad > 8) throw new BadRequestException('pad must be 3–8 digits.');
        next.employee_id_format.pad = pad;
      }
    }
    for (const k of Object.keys(KEYS) as (keyof HrmsSettings)[]) {
      if (JSON.stringify(before[k]) === JSON.stringify(next[k])) continue;
      await this.prisma.systemSetting.upsert({
        where: { key: KEYS[k] },
        create: { key: KEYS[k], value: next[k] as unknown as Prisma.InputJsonValue, updatedBy: actor.id },
        update: { value: next[k] as unknown as Prisma.InputJsonValue, updatedBy: actor.id },
      });
    }
    await this.audit.change({ actorId: actor.id, event: 'HRMS_SETTINGS_CHANGE', entityType: 'system_settings', before: before as unknown as Record<string, unknown>, after: next as unknown as Record<string, unknown>, reason });
    return this.get();
  }
}
