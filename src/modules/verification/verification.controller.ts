import { Controller, Get, Post, Body, Param, Query, Req, NotFoundException } from '@nestjs/common';
import { ApiTags, ApiBearerAuth, ApiOperation, ApiBody, ApiQuery, ApiParam } from '@nestjs/swagger';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles, UserRole } from '../auth/decorators/roles.decorator';
import { VerificationService } from './verification.service';

// Spec: DL/Aadhaar Verify (Pillar 1) and PV/Medical (Pillars 3/4) — RM=Y, Admin=Y,
// Staff/Client/Finance=no access. Confirmed live in the audit: POST /verification/dl
// returned 201 for STAFF, CLIENT and FINANCE tokens before this fix.
@ApiTags('Verification', 'Mobile App RM APIs')
@ApiBearerAuth()
@Roles(UserRole.RM, UserRole.ADMIN)
@Controller({ path: 'verification', version: '1' })
export class VerificationController {
  constructor(private readonly verificationService: VerificationService) {}

  @Get(':staffId')
  @ApiOperation({
    summary: 'Read back all 5 verification track statuses for a staff member',
    description:
      'Aggregates every VerificationTrack row (aadhaar/dl/echallan/pv/medical) persisted by the ' +
      'verify-action endpoints below, plus which tracks are actually required for this staff\'s ' +
      'series. Previously there was no way to read this back after navigating away from the ' +
      'verification screen — only POST actions existed.',
  })
  @ApiParam({ name: 'staffId', example: 'b0116bc6-b2db-45e3-a6af-530b285a777e' })
  async getStatus(@Param('staffId') staffId: string) {
    const status = await this.verificationService.getStatusForStaff(staffId);
    if (!status) throw new NotFoundException('Staff not found');
    return status;
  }

  @Post('dl')
  @ApiOperation({
    summary: 'Verify driving licence via Sarathi API',
    description: '⚠️ Mock mode active (no SARATHI_API_KEY configured) — always returns a deterministic VALID mock result and persists it to VerificationTrack.',
  })
  @ApiBody({
    schema: {
      type: 'object',
      required: ['dl_number', 'dob'],
      properties: {
        dl_number: { type: 'string', example: 'DL-1420110012345' },
        dob: { type: 'string', example: '1992-03-15' },
        staff_id: { type: 'string', description: 'Pass this so the result is persisted to VerificationTrack', example: 'b0116bc6-b2db-45e3-a6af-530b285a777e' },
      },
    },
  })
  async verifyDL(@Body() body: { dl_number: string; dob: string; staff_id?: string }) {
    return this.verificationService.verifyDrivingLicence(body.dl_number, body.dob, body.staff_id);
  }

  @Post('echallan/:dlNumber')
  @ApiOperation({
    summary: 'Check eChallan violations for a DL',
    description: '⚠️ Mock mode active — always returns { count: 0, challans: [] } and persists CLEAR to VerificationTrack.',
  })
  @ApiParam({ name: 'dlNumber', example: 'DL-1420110012345' })
  @ApiQuery({ name: 'staff_id', required: false, description: 'Pass this so the result is persisted to VerificationTrack', example: 'b0116bc6-b2db-45e3-a6af-530b285a777e' })
  async checkEchallan(@Param('dlNumber') dlNumber: string, @Query('staff_id') staffId?: string) {
    return this.verificationService.checkEchallan(dlNumber, staffId);
  }

  @Post('aadhaar/generate-otp')
  @ApiOperation({
    summary: 'Step 1/2 — Send Aadhaar OTP via Sandbox KYC API',
    description:
      '⚠️ Mock mode active (no SANDBOX_API_KEY/SANDBOX_API_SECRET configured) — returns a deterministic ' +
      'fake reference_id, no real OTP sent. In real mode, UIDAI sends a 6-digit OTP to the mobile number ' +
      "linked to this Aadhaar. Nothing is persisted yet — call aadhaar/verify-otp next with the OTP the " +
      'staff receives.',
  })
  @ApiBody({
    schema: {
      type: 'object',
      properties: {
        aadhaar_number: { type: 'string', example: '999988887777', description: '12-digit Aadhaar number. Leave it out (or send the masked value) together with staff_id to use the number on file.' },
        staff_id: { type: 'string', description: 'Staff whose stored Aadhaar is used when aadhaar_number is missing or masked (HRMS P0: screens see Aadhaar masked).' },
      },
    },
  })
  async generateAadhaarOtp(@Body() body: { aadhaar_number?: string; staff_id?: string }) {
    const aadhaar = await this.verificationService.resolveAadhaarNumber(body.aadhaar_number, body.staff_id);
    return this.verificationService.generateAadhaarOtp(aadhaar);
  }

  @Post('aadhaar/verify-otp')
  @ApiOperation({
    summary: 'Step 2/2 — Verify the Aadhaar OTP and persist the result',
    description:
      '⚠️ Mock mode active (no SANDBOX_API_KEY/SANDBOX_API_SECRET configured) — always returns a deterministic ' +
      'verified mock result and persists it to VerificationTrack.',
  })
  @ApiBody({
    schema: {
      type: 'object',
      required: ['reference_id', 'otp'],
      properties: {
        reference_id: { type: 'string', description: 'From aadhaar/generate-otp' },
        otp: { type: 'string', example: '123456', description: 'Any value accepted in mock mode' },
        aadhaar_number: { type: 'string', example: '999988887777', description: 'Same number sent to generate-otp — only used for the last-4-digits display value' },
        staff_id: { type: 'string', description: 'Pass this so the result is persisted to VerificationTrack', example: 'b0116bc6-b2db-45e3-a6af-530b285a777e' },
      },
    },
  })
  async verifyAadhaarOtp(@Body() body: { reference_id: string; otp: string; aadhaar_number?: string; staff_id?: string }) {
    const aadhaar = await this.verificationService.resolveAadhaarNumber(body.aadhaar_number, body.staff_id);
    return this.verificationService.verifyAadhaarOtp(body.reference_id, body.otp, aadhaar, body.staff_id);
  }

  @Post('pv/submit/:staffId')
  @ApiOperation({ summary: 'Submit police verification request (real — always creates a PENDING VerificationTrack record)' })
  @ApiBody({
    schema: {
      type: 'object',
      properties: { notes: { type: 'string', example: 'Submitted at local police station' } },
    },
  })
  async submitPV(@Param('staffId') staffId: string, @Body() details: any) {
    return this.verificationService.submitPoliceVerification(staffId, details);
  }

  @Post('pv/:staffId/close')
  @Roles(UserRole.RM, UserRole.BM, UserRole.ADMIN)
  @ApiOperation({
    summary: 'Close a submitted PV request with a real result (CLEAR/ADVERSE)',
    description:
      'The endpoint that was missing: submit only ever creates a PENDING VerificationTrack row — ' +
      'nothing moved it forward, and the field the S5_DEPLOY gate actually reads ' +
      '(StaffApplicant.pv_status) was a completely separate, never-updated column. This writes ' +
      'both atomically and requires a prior submit to exist.',
  })
  @ApiBody({
    schema: {
      type: 'object',
      required: ['result'],
      properties: {
        result: { type: 'string', enum: ['CLEAR', 'ADVERSE'] },
        notes: { type: 'string', example: 'Verification certificate received from local police station' },
      },
    },
  })
  async closePV(
    @Param('staffId') staffId: string,
    @Body() body: { result: 'CLEAR' | 'ADVERSE'; notes?: string },
    @Req() req: { user: { id: string } },
  ) {
    return this.verificationService.closePoliceVerification(staffId, body.result, body.notes, req.user?.id);
  }

  @Post('medical/submit/:staffId')
  @ApiOperation({ summary: 'Submit medical/sobriety test results (real — CLEAR/FAILED based on `passed`)' })
  @ApiBody({
    schema: {
      type: 'object',
      required: ['passed'],
      properties: {
        passed: { type: 'boolean', example: true },
        notes: { type: 'string', example: 'Blood alcohol 0.00, vision 6/6, drug screen negative' },
        verifiedBy: { type: 'string' },
      },
    },
  })
  async submitMedical(@Param('staffId') staffId: string, @Body() details: any) {
    return this.verificationService.submitMedicalVerification(staffId, details);
  }
}
