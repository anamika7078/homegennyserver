import { Injectable, ConflictException, NotFoundException, BadRequestException, OnModuleInit, Logger } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { ConfigService } from '@nestjs/config';
import { HttpService } from '@nestjs/axios';
import { AxiosResponse } from 'axios';
import { firstValueFrom } from 'rxjs';
import { BILLING_CYCLES } from '../../../common/finance/period.util';
import { stateCodeOf, stateNameOf } from '../../../common/finance/gst.util';

export interface PanVerificationResult {
  pan_number: string;
  name_on_pan: string;
  verified: boolean;
  raw: Record<string, any>;
}

export interface BranchItemDto {
  unit_code: string;
  unit_name: string;
  address?: string;
  state?: string;
  city?: string;
  pincode?: string;
  gstn?: string;
}

export interface CreateCustomerDto {
  customer_name: string;
  address: string;
  pan_card: string;
  gstn?: string;
  city?: string;
  state?: string;
  pincode?: string;
  branches?: BranchItemDto[];
  /** Optional — if supplied, a login-capable CLIENT account is provisioned and linked. */
  phone?: string;
  email?: string;
}

function generateUnitCode(name: string, existing: string[]): string {
  const clean = name.replace(/[^a-zA-Z0-9]/g, '').toUpperCase();
  const words = name.trim().toUpperCase().split(/\s+/).filter(Boolean);

  let base = '';
  if (words.length >= 3) {
    base = words.map((w) => w[0]).join('').slice(0, 5);
  }
  if (base.length < 3) {
    base = clean.slice(0, 5);
  }
  if (!base) base = 'UNIT';

  let code = `${base}-01`;
  let counter = 1;
  while (existing.includes(code)) {
    counter++;
    code = `${base}-${String(counter).padStart(2, '0')}`;
  }
  return code.toUpperCase();
}

function generateUnitName(name: string): string {
  return name.toUpperCase().slice(0, 50);
}

/**
 * The invoice series a customer bills under.
 *
 * This used to be `BILL/YYYYMM` — the month the customer was onboarded, and
 * nothing else. Every customer created in the same month therefore shared a
 * series, while `bill_seq` counts per customer, so the second such customer's
 * first invoice tried to take a number the first one already held and died on
 * the unique constraint with a bare 500. The unit code is unique per customer,
 * so putting it in front makes the series unique by construction.
 *
 * Existing customers keep the prefix they were created with: a tax series has
 * to stay continuous, and renumbering issued invoices is an accounting event,
 * not a migration. consolidated-invoice.service skips past numbers already
 * taken so those customers can still be billed.
 */
function buildBillPrefix(unitCode: string, month: number, year: number): string {
  const m = String(month).padStart(2, '0');
  const code = (unitCode || '').trim().replace(/\/+$/, '');
  return code ? `${code}/${year}${m}` : `BILL/${year}${m}`;
}

@Injectable()
export class FinanceCustomerService implements OnModuleInit {
  private readonly logger = new Logger(FinanceCustomerService.name);

  constructor(
    private readonly dataSource: DataSource,
    private readonly config: ConfigService,
    private readonly http: HttpService,
  ) {}

  async onModuleInit() {
    await this.ensureTablesExist();
  }

  private async ensureTablesExist() {
    try {
      await this.dataSource.query(`
        CREATE TABLE IF NOT EXISTS finance_customer_branches (
          id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
          customer_id UUID NOT NULL REFERENCES finance_customers(id) ON DELETE CASCADE,
          unit_code VARCHAR(50) UNIQUE NOT NULL,
          unit_name VARCHAR(255) NOT NULL,
          address TEXT,
          state VARCHAR(100),
          city VARCHAR(100),
          pincode VARCHAR(20),
          gstn VARCHAR(50),
          status VARCHAR(20) NOT NULL DEFAULT 'ACTIVE',
          created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
          updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
        )
      `);
      await this.dataSource.query(`
        DO $$ BEGIN ALTER TABLE finance_customer_branches ADD COLUMN pincode VARCHAR(20); EXCEPTION WHEN duplicate_column THEN NULL; END $$;
        DO $$ BEGIN ALTER TABLE finance_customers ADD COLUMN city VARCHAR(100); EXCEPTION WHEN duplicate_column THEN NULL; END $$;
        DO $$ BEGIN ALTER TABLE finance_customers ADD COLUMN state VARCHAR(100); EXCEPTION WHEN duplicate_column THEN NULL; END $$;
        DO $$ BEGIN ALTER TABLE finance_customers ADD COLUMN pincode VARCHAR(20); EXCEPTION WHEN duplicate_column THEN NULL; END $$;
      `);
    } catch (e: any) {
      this.logger.error(`Error bootstrapping customer branches table: ${e?.message}`);
    }
  }

  async createCustomer(dto: CreateCustomerDto) {
    await this.ensureTablesExist();

    if (!dto.customer_name || !dto.customer_name.trim()) {
      throw new BadRequestException('Customer name is required');
    }
    if (!dto.pan_card || !dto.pan_card.trim()) {
      throw new BadRequestException('PAN Card is required');
    }
    if (!dto.address || !dto.address.trim()) {
      throw new BadRequestException('Address is required');
    }

    // Check PAN uniqueness
    const panCheck = await this.dataSource.query<{ id: string }[]>(
      `SELECT id FROM finance_customers WHERE pan_card = $1`,
      [dto.pan_card.toUpperCase().trim()],
    );
    if (panCheck.length) {
      throw new ConflictException(`Customer with PAN ${dto.pan_card} already exists`);
    }

    // Collect existing unit codes across customers and customer branches
    let existingCustCodes: { unit_code: string }[] = [];
    let existingBranchCodes: { unit_code: string }[] = [];
    try {
      existingCustCodes = await this.dataSource.query<{ unit_code: string }[]>(
        `SELECT unit_code FROM finance_customers`,
      );
    } catch {
      existingCustCodes = [];
    }

    try {
      existingBranchCodes = await this.dataSource.query<{ unit_code: string }[]>(
        `SELECT unit_code FROM finance_customer_branches`,
      );
    } catch {
      existingBranchCodes = [];
    }

    const existingCodes = [
      ...existingCustCodes.map((r) => r.unit_code),
      ...existingBranchCodes.map((r) => r.unit_code),
    ];

    const primaryUnitCode = generateUnitCode(dto.customer_name, existingCodes);
    const primaryUnitName = generateUnitName(dto.customer_name);

    const now = new Date();
    const billPrefix = buildBillPrefix(primaryUnitCode, now.getMonth() + 1, now.getFullYear());

    // Execute in transaction runner
    const queryRunner = this.dataSource.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();

    try {
      // 1. Insert Customer Master
      const result: any = await queryRunner.query(
        `INSERT INTO finance_customers
           (id, customer_name, address, pan_card, gstn, bill_no_prefix, bill_seq,
            unit_code, unit_name, status, metadata, city, state, pincode, created_at, updated_at)
         VALUES
           (gen_random_uuid(), $1, $2, $3, $4, $5, 1, $6, $7, 'ACTIVE', '{}', $8, $9, $10, now(), now())
         RETURNING id`,
        [
          dto.customer_name.trim(),
          dto.address.trim(),
          dto.pan_card.toUpperCase().trim(),
          dto.gstn ? dto.gstn.toUpperCase().trim() : null,
          billPrefix,
          primaryUnitCode,
          primaryUnitName,
          dto.city ? dto.city.trim() : null,
          dto.state ? dto.state.trim() : null,
          dto.pincode ? dto.pincode.trim() : null,
        ],
      );

      const customerId = result[0].id;

      // 2. Insert Branch items into finance_customer_branches
      const branchItems = (dto.branches && dto.branches.length > 0)
        ? dto.branches
        : [
            {
              unit_code: primaryUnitCode,
              unit_name: primaryUnitName,
              address: dto.address,
              gstn: dto.gstn,
              city: dto.city,
              state: dto.state,
              pincode: dto.pincode,
            },
          ];

      for (const branch of branchItems) {
        const uCode = (branch.unit_code || primaryUnitCode).toUpperCase().trim();
        const uName = (branch.unit_name || primaryUnitName).trim();

        await queryRunner.query(
          `INSERT INTO finance_customer_branches (
            customer_id, unit_code, unit_name, address, state, city, pincode, gstn, status
          ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'ACTIVE')`,
          [
            customerId,
            uCode,
            uName,
            branch.address ? branch.address.trim() : dto.address.trim(),
            branch.state ? branch.state.trim() : (dto.state ? dto.state.trim() : null),
            branch.city ? branch.city.trim() : (dto.city ? dto.city.trim() : null),
            branch.pincode ? branch.pincode.trim() : (dto.pincode ? dto.pincode.trim() : null),
            branch.gstn ? branch.gstn.toUpperCase().trim() : (dto.gstn ? dto.gstn.toUpperCase().trim() : null),
          ],
        );
      }

      await queryRunner.commitTransaction();
      return this.getCustomer(customerId);
    } catch (err: any) {
      await queryRunner.rollbackTransaction();
      this.logger.error(`Error creating customer: ${err?.message}`);
      if (err?.code === '23505') {
        throw new ConflictException(`Duplicate record: PAN Card or Unit Code already exists`);
      }
      if (err instanceof ConflictException || err instanceof BadRequestException) {
        throw err;
      }
      throw new BadRequestException(err?.message || 'Failed to create customer');
    } finally {
      await queryRunner.release();
    }
  }

  async listCustomers(search?: string) {
    let sql = `
      SELECT c.id, c.customer_name, c.address, c.city, c.state, c.pincode, c.pan_card, c.gstn, c.billing_cycle, c.attendance_proof_mode,
             c.bill_no_prefix, c.bill_seq, c.unit_code, c.unit_name,
             c.status, c.metadata, c.created_at, c.updated_at
      FROM finance_customers c
    `;
    const params: unknown[] = [];
    if (search) {
      params.push(`%${search}%`);
      sql += ` WHERE c.customer_name ILIKE $1 OR c.pan_card ILIKE $1 OR c.unit_code ILIKE $1`;
    }
    sql += ` ORDER BY c.created_at DESC`;
    return this.dataSource.query(sql, params);
  }

  async getCustomer(id: string) {
    const rows = await this.dataSource.query(
      `SELECT c.id, c.customer_name, c.address, c.city, c.state, c.pincode, c.pan_card, c.gstn,
              c.bill_no_prefix, c.bill_seq, c.unit_code, c.unit_name,
              c.status, c.metadata, c.created_at, c.updated_at, c.billing_cycle, c.attendance_proof_mode
       FROM finance_customers c
       WHERE c.id = $1`,
      [id],
    );
    if (!rows.length) throw new NotFoundException(`Customer ${id} not found`);
    return rows[0];
  }

  /**
   * Everything about one customer for one month, in a single call.
   *
   * Opening a customer used to mean the list and nothing else — who worked
   * there, whether they turned up, and what was billed all lived on different
   * screens. This gathers them so the dialog is filled the moment it opens
   * rather than fetching four times and rendering in pieces.
   *
   * The attendance comes back as one row per staff member with a day-by-day
   * map, which is what a month grid needs; days nobody worked simply are not
   * in the map.
   */
  async getCustomerOverview(id: string, month: number, year: number) {
    const customer = await this.getCustomer(id);

    const placements = await this.dataSource.query<any[]>(
      `SELECT p.id, p.placement_type, p.status::text AS status,
              p.staff_salary, p.management_fee, p.hourly_rate, p.hourly_fee,
              p.shift_hours, p.trial_start_date, p.trial_end_date, p.confirmed_at,
              sa.id AS staff_id, sa.staff_code, sa.full_name AS staff_name,
              sa.mobile AS staff_mobile, sa.series::text AS series,
              e.id AS employee_id
         FROM placements p
         JOIN staff_applicants sa ON sa.id = p.staff_id
         LEFT JOIN employees e ON e.staff_applicant_id = sa.id AND e.deleted_at IS NULL
        WHERE p.client_id = $1
        ORDER BY (p.status = 'CONFIRMED') DESC, sa.full_name`,
      [id],
    );

    const active = placements.filter((p) => p.status === 'CONFIRMED' || p.status === 'TRIAL');

    // One query for every placement's month, rather than one per staff member.
    const attendance = active.length
      ? await this.dataSource.query<any[]>(
          // The day number comes from Postgres, not from JavaScript. The pg
          // driver hands a `date` column back as a JS Date at *local*
          // midnight, so on this IST server getUTCDate() reads the day before
          // — the 3rd of the month rendered as the 2nd. Ask the database for
          // the number it already knows.
          `SELECT placement_id, EXTRACT(DAY FROM attendance_date)::int AS day,
                  attendance_date, status::text AS status, hours_worked
             FROM staff_daily_attendance
            WHERE placement_id = ANY($1::uuid[])
              AND EXTRACT(MONTH FROM attendance_date) = $2
              AND EXTRACT(YEAR  FROM attendance_date) = $3
            ORDER BY attendance_date`,
          [active.map((p) => p.id), month, year],
        )
      : [];

    const byPlacement = new Map<string, Record<number, { status: string; hours: number | null }>>();
    for (const row of attendance) {
      const bucket = byPlacement.get(row.placement_id) ?? {};
      bucket[row.day] = {
        status: row.status,
        hours: row.hours_worked === null ? null : Number(row.hours_worked),
      };
      byPlacement.set(row.placement_id, bucket);
    }

    const invoices = await this.dataSource.query<any[]>(
      `SELECT id, invoice_number, period_month, period_year, status::text AS status,
              document_type, total_amount, staff_salary_component, management_fee,
              gst_amount, due_date, created_at
         FROM client_invoices
        WHERE client_id = $1
        ORDER BY period_year DESC, period_month DESC, created_at DESC`,
      [id],
    );

    const worked = (s: string) => ['PRESENT', 'HALF_DAY', 'OVERTIME'].includes(s);

    return {
      customer,
      period: { month, year, days_in_month: new Date(Date.UTC(year, month, 0)).getUTCDate() },
      staff: active.map((p) => {
        const days = byPlacement.get(p.id) ?? {};
        const workedDays = Object.values(days).filter((d) => worked(d.status)).length;
        const hours = Object.values(days)
          .filter((d) => worked(d.status))
          .reduce((s, d) => s + (d.hours ?? 0), 0);
        return {
          placement_id: p.id,
          staff_id: p.staff_id,
          employee_id: p.employee_id,
          staff_code: p.staff_code,
          staff_name: p.staff_name,
          mobile: p.staff_mobile,
          series: p.series,
          placement_type: p.placement_type,
          status: p.status,
          shift_hours: p.shift_hours,
          staff_salary: p.staff_salary === null ? null : Number(p.staff_salary),
          management_fee: p.management_fee === null ? null : Number(p.management_fee),
          hourly_rate: p.hourly_rate === null ? null : Number(p.hourly_rate),
          hourly_fee: p.hourly_fee === null ? null : Number(p.hourly_fee),
          trial_start_date: p.trial_start_date,
          trial_end_date: p.trial_end_date,
          confirmed_at: p.confirmed_at,
          /** day-of-month → what happened that day. Absent days are absent. */
          days,
          days_worked: workedDays,
          hours_worked: Math.round(hours * 10) / 10,
        };
      }),
      /** Everyone who has ever been placed here, including those who left. */
      staff_total: placements.length,
      staff_active: active.length,
      invoices,
    };
  }

  /**
   * PAN verification — mirrors VerificationService.verifyAadhaar's shape
   * (mock mode until a real provider is configured), but finance_customers
   * has no dedicated VerificationTrack-style table, so the result is merged
   * into its existing `metadata` JSON column instead — same "no migration
   * needed" pattern already used for Placement.wage_config/wage_breakup.
   */
  async verifyPan(customerId: string): Promise<PanVerificationResult> {
    const customer = await this.getCustomer(customerId);
    const panNumber = String(customer.pan_card ?? '').toUpperCase().trim();
    if (!panNumber) throw new BadRequestException('Customer has no PAN on file');

    const apiUrl = this.config.get<string>('app.panVerification.apiUrl') ?? '';
    const apiKey = this.config.get<string>('app.panVerification.apiKey') ?? '';
    const mockMode = !apiKey || this.config.get('app.panVerification.mockMode') === 'true';

    let result: PanVerificationResult;
    if (mockMode) {
      this.logger.warn(`[PAN] Mock mode active for ${panNumber} — no PAN_VERIFICATION_API_KEY configured`);
      result = { pan_number: panNumber, name_on_pan: customer.customer_name, verified: true, raw: { mock: true } };
    } else {
      try {
        const res = await firstValueFrom<AxiosResponse<Record<string, unknown>>>(
          this.http.post(`${apiUrl}/pan/verify`, { pan: panNumber },
            { headers: { Authorization: `Bearer ${apiKey}` }, timeout: 10000 }),
        );
        result = this.mapPanResponse(panNumber, res.data);
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        this.logger.error(`PAN verification error ${panNumber}: ${msg}`);
        throw new BadRequestException(`PAN verification failed: ${msg}`);
      }
    }

    await this.dataSource.query(
      `UPDATE finance_customers SET metadata = metadata || $2::jsonb, updated_at = now() WHERE id = $1`,
      [customerId, JSON.stringify({ pan_verification: { ...result, verified_at: new Date().toISOString() } })],
    );

    return result;
  }

  private mapPanResponse(panNumber: string, data: Record<string, unknown>): PanVerificationResult {
    return {
      pan_number: panNumber,
      name_on_pan: String(data['registered_name'] ?? data['name'] ?? ''),
      verified: data['status'] === 'VALID' || data['category'] != null,
      raw: data,
    };
  }

  async getCustomerBranches(customerId: string) {
    return this.dataSource.query(
      `SELECT * FROM finance_customer_branches WHERE customer_id = $1 AND status = 'ACTIVE' ORDER BY created_at ASC`,
      [customerId],
    );
  }

  async addCustomerBranch(customerId: string, dto: BranchItemDto) {
    const customer = await this.getCustomer(customerId);

    // Check unit_code uniqueness
    const existing = await this.dataSource.query<{ id: string }[]>(
      `SELECT id FROM finance_customer_branches WHERE unit_code = $1`,
      [dto.unit_code.toUpperCase().trim()],
    );
    if (existing.length) {
      throw new ConflictException(`Unit Code ${dto.unit_code} already exists`);
    }

    await this.dataSource.query(
      `INSERT INTO finance_customer_branches (
        customer_id, unit_code, unit_name, address, state, city, pincode, gstn, status
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'ACTIVE')`,
      [
        customerId,
        dto.unit_code.toUpperCase().trim(),
        dto.unit_name.trim(),
        dto.address || customer.address,
        dto.state || null,
        dto.city || null,
        dto.pincode || null,
        dto.gstn ? dto.gstn.toUpperCase().trim() : (customer.gstn || null),
      ],
    );

    return this.getCustomer(customerId);
  }

  async listAllCustomerBranches() {
    return this.dataSource.query(
      `SELECT b.*, c.customer_name, c.pan_card
       FROM finance_customer_branches b
       JOIN finance_customers c ON b.customer_id = c.id
       WHERE b.status = 'ACTIVE'
       ORDER BY c.customer_name ASC, b.unit_code ASC`,
    );
  }

  async updateCustomer(
    id: string,
    dto: Partial<CreateCustomerDto> & { status?: string; billing_cycle?: string; attendance_proof_mode?: string },
  ) {
    const existing = await this.getCustomer(id);

    // How the client confirms attendance: APP (taps in the client app), PAPER
    // (signs the printed muster roll), BOTH.
    let proofMode: string | undefined;
    if (dto.attendance_proof_mode !== undefined) {
      proofMode = String(dto.attendance_proof_mode).toUpperCase();
      if (!['APP', 'PAPER', 'BOTH'].includes(proofMode)) {
        throw new BadRequestException('attendance_proof_mode must be APP, PAPER or BOTH.');
      }
    }

    // How often this client is invoiced automatically. MANUAL: never.
    let billingCycle: string | undefined;
    if (dto.billing_cycle !== undefined) {
      billingCycle = String(dto.billing_cycle).toUpperCase();
      if (!(BILLING_CYCLES as readonly string[]).includes(billingCycle)) {
        throw new BadRequestException(`billing_cycle must be one of ${BILLING_CYCLES.join(', ')}.`);
      }
    }
    // The state decides CGST+SGST against IGST, and a blank one now stops a
    // Tax Invoice — so it has to be editable, and stored as the state's name.
    let state: string | null | undefined;
    if (dto.state !== undefined) {
      const raw = String(dto.state ?? '').trim();
      if (!raw) state = null;
      else {
        const code = stateCodeOf(raw);
        if (!code) throw new BadRequestException(`"${raw}" is not a recognised Indian state.`);
        state = stateNameOf(code);
      }
    }
    if (proofMode !== undefined) {
      await this.dataSource.query(
        `UPDATE finance_customers SET attendance_proof_mode = $1, updated_at = now() WHERE id = $2`,
        [proofMode, id],
      );
    }
    if (billingCycle !== undefined || state !== undefined || dto.city !== undefined) {
      await this.dataSource.query(
        `UPDATE finance_customers SET
           billing_cycle = COALESCE($1, billing_cycle),
           state = CASE WHEN $2::boolean THEN $3 ELSE state END,
           city = CASE WHEN $4::boolean THEN $5 ELSE city END,
           updated_at = now()
         WHERE id = $6`,
        [billingCycle ?? null, state !== undefined, state ?? null,
         dto.city !== undefined, dto.city?.trim() || null, id],
      );
    }
    await this.dataSource.query(
      `UPDATE finance_customers SET
         customer_name = $1, address = $2, pan_card = $3,
         gstn = $4, status = $5, unit_name = $6, updated_at = now()
       WHERE id = $7`,
      [
        dto.customer_name ?? existing.customer_name,
        dto.address ?? existing.address,
        (dto.pan_card ?? existing.pan_card)?.toUpperCase() ?? null,
        dto.gstn ? dto.gstn.toUpperCase() : existing.gstn,
        dto.status ?? existing.status,
        generateUnitName(dto.customer_name ?? existing.customer_name),
        id,
      ],
    );
    return this.getCustomer(id);
  }

  /**
   * A client who signed up from the app with a mobile number only.
   *
   * finance_customers needs a name and a unit code from day one (every client
   * screen resolves the login to this row), so the row is made now: the name
   * is the one given, or "New client <phone>"; address and PAN stay empty.
   * Without a real name the unit code is a provisional NEW-nn, replaced by one
   * built from the real name in completeProfile() — while nothing has been
   * billed or quoted under it.
   */
  async createPendingCustomer(params: { phone: string; name?: string }) {
    await this.ensureTablesExist();
    const name = params.name?.trim() || '';
    const customerName = name || `New client ${params.phone}`;

    const existingCodes = await this.allUnitCodes();
    const unitCode = name ? generateUnitCode(name, existingCodes) : generateUnitCode('NEW', existingCodes);
    const unitName = generateUnitName(customerName);
    const now = new Date();
    const billPrefix = buildBillPrefix(unitCode, now.getMonth() + 1, now.getFullYear());
    const metadata = { self_registered: true, name_pending: !name, unit_code_provisional: !name };

    const queryRunner = this.dataSource.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();
    try {
      const result: { id: string }[] = await queryRunner.query(
        `INSERT INTO finance_customers
           (id, customer_name, address, pan_card, gstn, bill_no_prefix, bill_seq,
            unit_code, unit_name, status, metadata, created_at, updated_at)
         VALUES (gen_random_uuid(), $1, NULL, NULL, NULL, $2, 1, $3, $4, 'ACTIVE', $5::jsonb, now(), now())
         RETURNING id`,
        [customerName, billPrefix, unitCode, unitName, JSON.stringify(metadata)],
      );
      await queryRunner.query(
        `INSERT INTO finance_customer_branches (customer_id, unit_code, unit_name, status)
         VALUES ($1, $2, $3, 'ACTIVE')`,
        [result[0].id, unitCode, unitName],
      );
      await queryRunner.commitTransaction();
      return this.getCustomer(result[0].id);
    } catch (err: any) {
      await queryRunner.rollbackTransaction();
      this.logger.error(`Error creating pending customer: ${err?.message}`);
      throw new BadRequestException(err?.message || 'Failed to create customer');
    } finally {
      await queryRunner.release();
    }
  }

  /**
   * Fills in a client's profile — from the app (PATCH /client/profile, or the
   * `profile` block of their first staff request) or from the RM's lead view.
   * Only the fields given are changed. A provisional unit code is rebuilt from
   * the real name the first time one arrives, unless an invoice or a commercial
   * calculation already carries it.
   */
  async completeProfile(
    customerId: string,
    dto: {
      name?: string; address?: string; city?: string; state?: string; pincode?: string;
      pan_card?: string; gstn?: string;
    },
  ) {
    const existing = await this.getCustomer(customerId);
    const meta = (existing.metadata ?? {}) as Record<string, unknown>;
    const name = dto.name?.trim() || undefined;
    const pan = dto.pan_card?.trim().toUpperCase() || undefined;

    if (pan && pan !== existing.pan_card) {
      const taken = await this.dataSource.query<{ id: string }[]>(
        `SELECT id FROM finance_customers WHERE pan_card = $1 AND id <> $2`,
        [pan, customerId],
      );
      if (taken.length) throw new ConflictException(`Another customer already has PAN ${pan}`);
    }

    await this.dataSource.query(
      `UPDATE finance_customers SET
         customer_name = COALESCE($2, customer_name),
         unit_name     = CASE WHEN $2::text IS NULL THEN unit_name ELSE $3 END,
         address       = COALESCE($4, address),
         city          = COALESCE($5, city),
         state         = COALESCE($6, state),
         pincode       = COALESCE($7, pincode),
         pan_card      = COALESCE($8, pan_card),
         gstn          = COALESCE($9, gstn),
         metadata      = CASE WHEN $2::text IS NULL THEN metadata ELSE metadata || '{"name_pending": false}'::jsonb END,
         updated_at    = now()
       WHERE id = $1`,
      [
        customerId,
        name ?? null,
        name ? generateUnitName(name) : null,
        dto.address?.trim() || null,
        dto.city?.trim() || null,
        dto.state?.trim() || null,
        dto.pincode?.trim() || null,
        pan ?? null,
        dto.gstn?.trim().toUpperCase() || null,
      ],
    );
    // The primary branch follows the customer's own address (WP4.3: a family
    // that moved kept the old address on the branch, and so on the invoice).
    // A field Finance set differently on the branch is left alone: only an
    // empty one, or one still equal to the customer's old value, moves.
    await this.dataSource.query(
      `UPDATE finance_customer_branches SET
         address = CASE WHEN address IS NULL OR address = $7 THEN COALESCE($3, address) ELSE address END,
         city    = CASE WHEN city    IS NULL OR city    = $8 THEN COALESCE($4, city)    ELSE city    END,
         state   = CASE WHEN state   IS NULL OR state   = $9 THEN COALESCE($5, state)   ELSE state   END,
         pincode = CASE WHEN pincode IS NULL OR pincode = $10 THEN COALESCE($6, pincode) ELSE pincode END,
         updated_at = now()
       WHERE customer_id = $1 AND unit_code = $2`,
      [customerId, existing.unit_code, dto.address?.trim() || null, dto.city?.trim() || null,
       dto.state?.trim() || null, dto.pincode?.trim() || null,
       existing.address ?? null, existing.city ?? null, existing.state ?? null, existing.pincode ?? null],
    );

    if (name && meta.unit_code_provisional === true) {
      const [{ used }] = await this.dataSource.query<{ used: boolean }[]>(
        `SELECT EXISTS (SELECT 1 FROM client_invoices WHERE client_id = $1)
             OR EXISTS (SELECT 1 FROM finance_commercial_calculations WHERE customer_id = $1) AS used`,
        [customerId],
      );
      if (!used) {
        const codes = (await this.allUnitCodes()).filter((c) => c !== existing.unit_code);
        const unitCode = generateUnitCode(name, codes);
        const now = new Date();
        await this.dataSource.query(
          `UPDATE finance_customers SET unit_code = $2, bill_no_prefix = $3,
             metadata = metadata || '{"unit_code_provisional": false}'::jsonb
           WHERE id = $1`,
          [customerId, unitCode, buildBillPrefix(unitCode, now.getMonth() + 1, now.getFullYear())],
        );
        await this.dataSource.query(
          `UPDATE finance_customer_branches SET unit_code = $3, unit_name = $4, updated_at = now()
           WHERE customer_id = $1 AND unit_code = $2`,
          [customerId, existing.unit_code, unitCode, generateUnitName(name)],
        );
      }
    }
    return this.getCustomer(customerId);
  }

  /** What a client still has to give before they can ask for staff. */
  /**
   * What a client who signed up from the app still has to give before they
   * can ask for staff (docs/REGISTRATION_ONBOARDING_PLAN.md §A6). A customer
   * Finance or an RM created is never held back by this — they were set up
   * by hand and have no app profile to finish.
   */
  static missingProfileFields(c: {
    customer_name?: string | null; address?: string | null; city?: string | null; pincode?: string | null; metadata?: unknown;
  }): string[] {
    const meta = (c.metadata ?? {}) as Record<string, unknown>;
    if (meta.self_registered !== true) return [];
    const missing: string[] = [];
    // Until then customer_name holds the placeholder "New client <phone>".
    if (meta.name_pending === true || !c.customer_name?.trim()) missing.push('name');
    if (!c.address?.trim()) missing.push('address');
    if (!c.city?.trim()) missing.push('city');
    if (!c.pincode?.trim()) missing.push('pincode');
    return missing;
  }

  private async allUnitCodes(): Promise<string[]> {
    const rows = await this.dataSource.query<{ unit_code: string }[]>(
      `SELECT unit_code FROM finance_customers UNION SELECT unit_code FROM finance_customer_branches`,
    );
    return rows.map((r) => r.unit_code);
  }

  /**
   * What this customer's next invoice number will be. Read-only.
   *
   * This used to reserve the number itself: it rewrote `bill_no_prefix` to the
   * current month and reset `bill_seq` to 1 whenever the month had turned. But
   * invoices are numbered by consolidated-invoice.service, which takes the next
   * number inside its own transaction — so a call to this endpoint moved the
   * counter under it and could send a series back to 0001 over numbers that
   * were already issued. Nothing consumed the number it returned. It now only
   * reports, and the invoicing path remains the single place a number is taken.
   */
  async generateBillNumber(customerId: string): Promise<string> {
    const rows = await this.dataSource.query<{ bill_no_prefix: string; bill_seq: number }[]>(
      `SELECT bill_no_prefix, bill_seq FROM finance_customers WHERE id = $1`,
      [customerId],
    );
    if (!rows.length) throw new NotFoundException(`Customer ${customerId} not found`);

    const prefix = (rows[0].bill_no_prefix || 'INV').trim().replace(/\/+$/, '');
    return `${prefix}/${String((rows[0].bill_seq ?? 0) + 1).padStart(4, '0')}`;
  }
}
