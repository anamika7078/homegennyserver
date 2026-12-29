import {
  BadRequestException, Body, Controller, Delete, Get, Param, Patch, Post, Put, Query, Req, Res, UploadedFile, UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { memoryStorage } from 'multer';
import { ApiBearerAuth, ApiBody, ApiConsumes, ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import { Response } from 'express';
import { Roles, UserRole } from '../auth/decorators/roles.decorator';
import { AuthUser } from '../../common/guards/branch-scope.util';
import { sendStoredFile } from '../../common/storage/send-file.util';
import { CarePlanService } from './care-plan.service';
import { CookService } from './cook.service';
import { InstructionsService } from './instructions.service';
import { CareFilesService, ProofFields } from './care-files.service';
import { ClientUpdatesService } from './client-updates.service';
import { MenuCatalogService } from './menu-catalog.service';
import { CheckinsService } from './checkins.service';
import { CareSettingsService } from './care-settings.service';
import { ProofService } from './proof.service';
import { ReviewService } from './review.service';
import { ScoreService } from './score.service';
import { istNow, parseDate } from './care-access.service';
import { AuditReportService } from './audit-report.service';
import { RemarksService } from './remarks.service';
import { RoutinesService } from './routines.service';
import { SiteReadinessService } from './site-readiness.service';
import { HandoverService } from './handover.service';

type Req = { user: AuthUser };
const ALL = [UserRole.CLIENT, UserRole.STAFF, UserRole.RM, UserRole.BM, UserRole.ADMIN];

/**
 * One placement's daily care — shared by the client app, the staff app and the
 * RM web. Who may do what is decided per call (CareAccessService): the client
 * writes the plan, menu and instructions; the staff ticks, logs and answers;
 * the RM reads everything in their scope.
 */
@ApiTags('Daily Care')
@ApiBearerAuth()
@Roles(...ALL)
@Controller({ path: 'care/placements/:pid', version: '1' })
export class PlacementCareController {
  constructor(
    private readonly care: CarePlanService,
    private readonly cook: CookService,
    private readonly instructions: InstructionsService,
    private readonly updates: ClientUpdatesService,
    private readonly proof: ProofService,
    private readonly score: ScoreService,
    private readonly auditReport: AuditReportService,
    private readonly remarks: RemarksService,
    private readonly routines: RoutinesService,
    private readonly handovers: HandoverService,
  ) {}

  @Get('handovers')
  @ApiOperation({ summary: "R6: the home's shift handover notes (family/office: default last 7 days, max 31, with read_by; caregiver: last 3 days with is_read)" })
  @ApiQuery({ name: 'from', required: false })
  @ApiQuery({ name: 'to', required: false })
  listHandovers(@Req() req: Req, @Param('pid') pid: string, @Query() q: { from?: string; to?: string }) {
    return this.handovers.forHome(req.user, pid, q.from, q.to);
  }

  @Post('plan/routine-draft')
  @ApiOperation({ summary: 'Family or office: the care plan with these routines added (R4) — NOT saved. Show it in the editor, let them change it, then PUT plan with the draft (it carries applied_routines).' })
  @ApiBody({ schema: { type: 'object', example: { routine_ids: ['<routine id>'], base: '(optional) the unsaved plan from the editor, same shape as PUT plan' } } })
  routineDraft(@Req() req: Req, @Param('pid') pid: string, @Body() body: Record<string, unknown>) {
    return this.routines.draft(req.user, pid, body);
  }

  @Get('remarks')
  @ApiOperation({ summary: "Every remark on the home's care plan items, newest first (R3). Caregiver: is_new per remark + unread count; family/office: read_by." })
  listRemarks(@Req() req: Req, @Param('pid') pid: string) {
    return this.remarks.list(req.user, pid);
  }

  @Post('plan/items/:type/:itemId/remarks')
  @ApiOperation({ summary: 'Family or RM/BM/Admin: add a remark under a plan item (type MEDICATION | VITAL | ACTIVITY, itemId = the item id in the plan). Caregivers are told; no new plan version.' })
  @ApiBody({ schema: { type: 'object', example: { text: 'Give with warm water, not cold.' } } })
  addRemark(@Req() req: Req, @Param('pid') pid: string, @Param('type') type: string, @Param('itemId') itemId: string, @Body() body: Record<string, unknown>) {
    return this.remarks.add(req.user, pid, type, itemId, body);
  }

  @Get('score')
  @ApiOperation({ summary: 'Completion score per day (D8: proven ÷ closed − exceptions) and the average — client and RM side' })
  @ApiQuery({ name: 'from', required: false })
  @ApiQuery({ name: 'to', required: false })
  getScore(@Req() req: Req, @Param('pid') pid: string, @Query() q: { from?: string; to?: string }) {
    return this.score.placementScore(req.user, pid, q.from, q.to);
  }

  @Get('summary')
  @ApiOperation({ summary: "The day in numbers (done, missed, with proof, flagged, score) plus the missed and flagged tasks — the family's daily summary" })
  @ApiQuery({ name: 'date', required: false })
  getSummary(@Req() req: Req, @Param('pid') pid: string, @Query('date') date?: string) {
    return this.score.summary(req.user, pid, date);
  }

  @Get('audit')
  @ApiOperation({ summary: 'Audit trail: every task event (created, reminded, acked, done, skipped, missed, flagged, reviewed, escalated, removed, moved) with who and when. Max 31 days.' })
  @ApiQuery({ name: 'from', required: false })
  @ApiQuery({ name: 'to', required: false })
  getAudit(@Req() req: Req, @Param('pid') pid: string, @Query() q: { from?: string; to?: string }) {
    return this.score.audit(req.user, pid, q.from, q.to);
  }

  @Get('audit-report')
  @ApiOperation({ summary: 'Weekly audit PDF: every task of the week with status, flags, a proof photo and the RM decision' })
  @ApiQuery({ name: 'week', required: false, example: '2026-W50' })
  async getAuditReport(@Req() req: Req, @Param('pid') pid: string, @Res() res: Response, @Query('week') week?: string) {
    const { buffer, filename } = await this.auditReport.weekly(req.user, pid, week);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.end(buffer);
  }

  @Get('gallery')
  @ApiOperation({ summary: 'Proof photos and videos by day (IST), grouped by task — client (last care.client_gallery_days), RM/BM/Admin (any date). Max 31 days.' })
  @ApiQuery({ name: 'from', required: false, example: '2026-12-01' })
  @ApiQuery({ name: 'to', required: false, example: '2026-12-08' })
  gallery(@Req() req: Req, @Param('pid') pid: string, @Query() q: { from?: string; to?: string }) {
    return this.proof.gallery(req.user, pid, q);
  }

  @Get('plan')
  @ApiOperation({ summary: 'Active care plan + version history + staff_acknowledged_at (caretaker placements)' })
  getPlan(@Req() req: Req, @Param('pid') pid: string) {
    return this.care.getPlan(req.user, pid);
  }

  @Put('plan')
  @ApiOperation({ summary: 'Client or RM/BM/Admin: write the care plan. Every save is a new version; the staff is notified with what changed (and the client, when the RM side edited). Medicines: frequency DAILY | ALTERNATE (needs start_date) | WEEKLY (needs days_of_week, 1 = Mon … 7 = Sun).' })
  @ApiBody({
    schema: {
      type: 'object',
      example: {
        patient: { name: 'Ramesh Kumar', age: 78, conditions: ['Diabetes'], allergies: ['Penicillin'], mobility: 'ASSISTED', doctor_name: 'Dr Mehta', doctor_phone: '9811111111' },
        medications: [
          { name: 'Metformin', dose: '500', unit: 'mg', route: 'ORAL', times: ['08:00', '20:00'], food_relation: 'AFTER', prescription_file_id: null },
          { name: 'Vitamin D3', dose: '1 sachet', times: ['09:00'], frequency: 'WEEKLY', days_of_week: [7] },
          { name: 'Iron', dose: '1 tablet', times: ['14:00'], frequency: 'ALTERNATE', start_date: '2026-12-10' },
        ],
        vitals: [{ type: 'BP', times: ['08:00'] }, { type: 'SUGAR_FASTING', times: ['07:30'], min: 70, max: 130 }],
        activities: [{ type: 'WALK', title: 'Evening walk', times: ['17:30'], duration_min: 20 }],
        diet_notes: 'Low salt, no sugar', dos: 'Help him stand slowly', donts: 'No sweets',
      },
    },
  })
  savePlan(@Req() req: Req, @Param('pid') pid: string, @Body() body: Record<string, unknown>) {
    return this.care.savePlan(req.user, pid, body);
  }

  @Get('day')
  @ApiOperation({ summary: "One day's checklist + summary + daily report (default today, IST)" })
  @ApiQuery({ name: 'date', required: false, example: '2026-10-12' })
  day(@Req() req: Req, @Param('pid') pid: string, @Query('date') date?: string) {
    return this.care.getDay(req.user, pid, date);
  }

  @Get('home-day')
  @ApiOperation({ summary: "The whole home's day (CARE_ROUTINES_PLAN R2): every caregiver's tasks with staff_name, Day/Night counts, who is on duty, and what no caregiver covers today. Family and office only." })
  @ApiQuery({ name: 'date', required: false, example: '2026-12-29' })
  homeDay(@Req() req: Req, @Param('pid') pid: string, @Query('date') date?: string) {
    return this.care.homeDay(req.user, pid, date);
  }

  @Get('history')
  @ApiOperation({ summary: 'Per-day adherence and every vital reading (default last 7 days, max 92)' })
  history(@Req() req: Req, @Param('pid') pid: string, @Query('from') from?: string, @Query('to') to?: string) {
    return this.care.history(req.user, pid, from, to);
  }

  @Get('food-profile')
  @ApiOperation({ summary: "The household's food profile + food chart (red: allergies, intolerances, medicine interactions; amber: restricted, health clashes) and whether the staff acknowledged it today — cook and caretaker placements" })
  foodProfile(@Req() req: Req, @Param('pid') pid: string) {
    return this.cook.getProfileForPlacement(req.user, pid);
  }

  @Get('menu')
  @ApiOperation({ summary: "A week's menu (Mon–Sun) with health warnings" })
  @ApiQuery({ name: 'week', required: false, description: '2026-W42 or any date in the week; default this week' })
  menu(@Req() req: Req, @Param('pid') pid: string, @Query('week') week?: string) {
    return this.cook.getMenu(req.user, pid, week);
  }

  @Put('menu')
  @ApiOperation({ summary: 'Client: set menu slots. items: [{ date, meal, dish_ids?: [], dishes?: ["Dal", {name, notes}], meal_time?: "08:30", special_instruction?, servings?, photo_file_ids?: [] }]; dish_ids and dishes both empty clears a slot.' })
  saveMenu(@Req() req: Req, @Param('pid') pid: string, @Body() body: Record<string, unknown>) {
    return this.cook.saveMenu(req.user, pid, body);
  }

  @Post('menu/copy-week')
  @ApiOperation({ summary: 'Client: "same as last week". { from_week, to_week, overwrite? } — weeks as 2026-W42 or any date in the week' })
  copyWeek(@Req() req: Req, @Param('pid') pid: string, @Body() body: Record<string, unknown>) {
    return this.cook.copyWeek(req.user, pid, body);
  }

  @Get('meals')
  @ApiOperation({ summary: 'What the cook made (default today) with ratings + 7/30-day averages' })
  meals(@Req() req: Req, @Param('pid') pid: string, @Query('from') from?: string, @Query('to') to?: string) {
    return this.cook.listMeals(req.user, pid, from, to);
  }

  @Get('instructions')
  @ApiOperation({ summary: 'Instructions on this placement, newest first' })
  @ApiQuery({ name: 'status', required: false, description: 'Comma list: SENT,ACKNOWLEDGED,DONE,REFUSED,CANCELLED' })
  listInstructions(@Req() req: Req, @Param('pid') pid: string, @Query('status') status?: string) {
    return this.instructions.list(req.user, pid, status);
  }

  @Post('instructions')
  @ApiOperation({ summary: 'Client: tell the staff something. { text?, voice_file_id?, kind: ONE_TIME|RECURRING, due_at?, recurrence?: { times[], days[] } }' })
  createInstruction(@Req() req: Req, @Param('pid') pid: string, @Body() body: Record<string, unknown>) {
    return this.instructions.create(req.user, pid, body);
  }

  @Get('report')
  @ApiOperation({ summary: 'Client/RM: monthly care report as a PDF' })
  @ApiQuery({ name: 'month', required: false, example: '2026-10' })
  async report(@Req() req: Req, @Param('pid') pid: string, @Res() res: Response, @Query('month') month?: string) {
    const { buffer, filename } = await this.updates.monthlyReport(req.user, pid, month);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.end(buffer);
  }
}

/** Photos, prescriptions, voice notes — upload first, then reference the id. */
@ApiTags('Daily Care')
@ApiBearerAuth()
@Roles(...ALL)
@Controller({ path: 'care-files', version: '1' })
export class CareFilesController {
  constructor(private readonly files: CareFilesService) {}

  @Post()
  @UseInterceptors(FileInterceptor('file', { storage: memoryStorage(), limits: { fileSize: 20 * 1024 * 1024 } }))
  @ApiConsumes('multipart/form-data')
  @ApiOperation({
    summary:
      'Upload. kind: PHOTO (jpg/png/webp ≤5MB), PRESCRIPTION (client or RM; +pdf ≤10MB), VOICE (mp3/m4a/aac/ogg/webm/wav ≤5MB). ' +
      'With task_id it is proof of that task (staff only): PHOTO = JPEG ≤2MB or VIDEO = MP4 ≤20MB, plus tag, captured_at (ISO), lat, lng, device_meta (JSON). ' +
      'Rejected if captured_at is more than care.clock_skew_max_min from server time, or before the task window opens; ' +
      'flagged OUTSIDE_WINDOW after it closes, GPS_MISMATCH when farther than care.gps_radius_m from the client home or without GPS.',
  })
  @ApiBody({
    schema: {
      type: 'object',
      required: ['placement_id', 'kind', 'file'],
      properties: {
        placement_id: { type: 'string' },
        kind: { type: 'string', enum: ['PHOTO', 'PRESCRIPTION', 'VOICE', 'VIDEO'] },
        file: { type: 'string', format: 'binary' },
        task_id: { type: 'string', description: 'Proof of this care task' },
        tag: { type: 'string', enum: ['MEDICINE', 'PATIENT', 'MEAL_BEFORE', 'MEAL_AFTER', 'READING', 'SETUP', 'MOBILITY', 'NIGHT', 'CHECKIN'] },
        captured_at: { type: 'string', example: '2026-12-09T08:02:10+05:30' },
        lat: { type: 'number' },
        lng: { type: 'number' },
        device_meta: { type: 'string', description: 'JSON object: raw EXIF / device info' },
      },
    },
  })
  upload(@Req() req: Req, @Body() body: ProofFields & { placement_id?: string; kind?: string }, @UploadedFile() file?: Express.Multer.File) {
    const { placement_id, kind, ...proof } = body;
    return this.files.upload(req.user, String(placement_id ?? ''), String(kind ?? ''), file, proof);
  }

  @Get(':id')
  @ApiOperation({ summary: 'Stream a file — same access as its placement' })
  async get(@Req() req: Req, @Param('id') id: string, @Res() res: Response) {
    const { row, stream } = await this.files.read(req.user, id);
    sendStoredFile(res, stream, row.mimeType, 'inline', row.originalName ?? undefined);
  }
}

/** The client-only calls that aren't about one placement. */
@ApiTags('Client Mobile App', 'Daily Care')
@ApiBearerAuth()
@Roles(UserRole.CLIENT)
@Controller({ path: 'client', version: '1' })
export class ClientCareController {
  constructor(
    private readonly cook: CookService,
    private readonly instructions: InstructionsService,
    private readonly catalog: MenuCatalogService,
    private readonly checkins: CheckinsService,
  ) {}

  @Post('dishes')
  @ApiOperation({ summary: '"+ Add as my dish". { name, category, diet: VEG|EGG|NON_VEG, meals? }. Same name already on the list → that dish, existing: true.' })
  addDish(@Req() req: Req, @Body() body: Record<string, unknown>) {
    return this.catalog.addOwn(req.user.id, body);
  }

  @Get('dishes')
  @ApiOperation({ summary: 'My own dishes' })
  myDishes(@Req() req: Req) {
    return this.catalog.listOwn(req.user.id);
  }

  @Delete('dishes/:id')
  @ApiOperation({ summary: 'Remove one of my dishes from the dropdown (menus that use it keep the name)' })
  removeDish(@Req() req: Req, @Param('id') id: string) {
    return this.catalog.removeOwn(req.user.id, id);
  }

  @Get('menu-template')
  @ApiOperation({ summary: 'The weekly menu template' })
  getTemplate(@Req() req: Req) {
    return this.cook.getTemplate(req.user.id);
  }

  @Put('menu-template')
  @ApiOperation({ summary: 'Weekly template: { items: [{ dow: MON..SUN, meal, dish_ids?, dishes?, meal_time?, special_instruction?, servings? }], active? }. Fills empty slots from today on; never overwrites a slot you set.' })
  saveTemplate(@Req() req: Req, @Body() body: Record<string, unknown>) {
    return this.cook.saveTemplate(req.user.id, body);
  }

  @Put('home-location')
  @ApiOperation({ summary: 'Set my home on the map: { lat, lng }. Used to check staff check-ins are at the house.' })
  homeLocation(@Req() req: Req, @Body() body: Record<string, unknown>) {
    return this.checkins.setOwnHome(req.user.id, body);
  }

  @Get('food-profile')
  @ApiOperation({ summary: "This household's food profile + suggestions from repeated meal feedback" })
  getProfile(@Req() req: Req) {
    return this.cook.getProfileForClient(req.user.id);
  }

  @Put('food-profile')
  @ApiOperation({ summary: 'Write the food profile. Every cook working here is notified with what changed.' })
  @ApiBody({ schema: { type: 'object', example: { diet_type: 'VEG', allergies: ['Peanuts'], no_known_allergies: false, spice_level: 2, salt: 'LOW', oil: 'LOW', health_conditions: ['DIABETIC'], cuisines: ['North Indian'], dislikes: 'Karela', family_size: 4, notes: '', meal_times: { BREAKFAST: '08:30', LUNCH: '13:00', DINNER: '20:30' }, texture: 'SOFT', intolerances: ['Lactose'], food_med_interactions: ['No grapefruit (BP medicine)'], restricted: ['Sugar'], medical_diet_notes: 'Diabetic diet' } } })
  saveProfile(@Req() req: Req, @Body() body: Record<string, unknown>) {
    return this.cook.saveProfile(req.user.id, body);
  }

  @Post('menu/:id/approve')
  @ApiOperation({ summary: "Approve the cook's suggested menu item" })
  approve(@Req() req: Req, @Param('id') id: string) {
    return this.cook.decideSuggestion(req.user, id, true);
  }

  @Post('menu/:id/reject')
  @ApiOperation({ summary: "Decline the cook's suggestion (reason required)" })
  reject(@Req() req: Req, @Param('id') id: string, @Body() body: { reason?: string }) {
    return this.cook.decideSuggestion(req.user, id, false, body?.reason);
  }

  @Post('meals/:id/feedback')
  @ApiOperation({ summary: 'Rate a meal. { rating: 1-5, tags?: [PERFECT, TOO_SPICY, LESS_SPICY, TOO_SALTY, LESS_SALT, OILY, UNDERCOOKED, OVERCOOKED, COLD, SMALL_PORTION], comment? }' })
  feedback(@Req() req: Req, @Param('id') id: string, @Body() body: Record<string, unknown>) {
    return this.cook.feedback(req.user, id, body);
  }

  @Post('instructions/:id/cancel')
  @ApiOperation({ summary: 'Withdraw an instruction that is not done yet' })
  cancel(@Req() req: Req, @Param('id') id: string) {
    return this.instructions.cancel(req.user, id);
  }
}

/** The staff app: today's work, and everything the family sent. */
/** Ready-made routines the family and office can start a plan from (R4). Active ones only. */
@ApiTags('Daily Care')
@ApiBearerAuth()
@Roles(UserRole.CLIENT, UserRole.RM, UserRole.BM, UserRole.ADMIN)
@Controller({ path: 'care/routines', version: '1' })
export class CareRoutinesController {
  constructor(private readonly routines: RoutinesService) {}

  @Get()
  @ApiOperation({ summary: 'Active routines with their checks and activities, for the "Add from a routine" picker' })
  list() {
    return this.routines.listActive();
  }
}

/** Admin: the routine library (R4). Every save is a new version; plans built from a routine are never changed by it. */
@ApiTags('Daily Care')
@ApiBearerAuth()
@Roles(UserRole.ADMIN)
@Controller({ path: 'admin/care-routines', version: '1' })
export class AdminCareRoutinesController {
  constructor(private readonly routines: RoutinesService) {}

  @Get()
  @ApiOperation({ summary: 'Every routine (active and draft) with how many homes use it' })
  list() {
    return this.routines.adminList();
  }

  @Get(':id')
  @ApiOperation({ summary: 'One routine with its version history' })
  get(@Param('id') id: string) {
    return this.routines.adminGet(id);
  }

  @Post()
  @ApiOperation({ summary: 'New routine: name, description, suits, items { vitals, activities, dos, donts, night_checks } (no medicines), active (default false)' })
  @ApiBody({
    schema: {
      type: 'object',
      example: {
        name: 'Diabetic elder', suits: 'Elderly with diabetes', active: false,
        items: { vitals: [{ type: 'SUGAR_FASTING', times: ['07:30'] }], activities: [{ type: 'WALK', title: 'Evening walk', times: ['17:30'], duration_min: 20 }], dos: 'Check the feet daily' },
      },
    },
  })
  create(@Req() req: Req, @Body() body: Record<string, unknown>) {
    return this.routines.create(req.user, body);
  }

  @Put(':id')
  @ApiOperation({ summary: 'Change a routine (only the fields sent): a new version' })
  update(@Req() req: Req, @Param('id') id: string, @Body() body: Record<string, unknown>) {
    return this.routines.update(req.user, id, body);
  }

  @Post(':id/active')
  @ApiOperation({ summary: 'Switch a routine on or off for families: { active: true }' })
  setActive(@Req() req: Req, @Param('id') id: string, @Body() body: { active?: unknown }) {
    return this.routines.setActive(req.user, id, body?.active);
  }
}

/** One remark (R3): its author edits or deletes it (Admin may delete any); a caregiver marks it read. */
@ApiTags('Daily Care')
@ApiBearerAuth()
@Roles(...ALL)
@Controller({ path: 'care/remarks', version: '1' })
export class CareRemarksController {
  constructor(private readonly remarks: RemarksService) {}

  @Patch(':id')
  @ApiOperation({ summary: 'The author changes the text of their remark' })
  @ApiBody({ schema: { type: 'object', example: { text: 'Give with warm water.' } } })
  edit(@Req() req: Req, @Param('id') id: string, @Body() body: Record<string, unknown>) {
    return this.remarks.edit(req.user, id, body);
  }

  @Delete(':id')
  @ApiOperation({ summary: 'The author (or an Admin) deletes a remark' })
  remove(@Req() req: Req, @Param('id') id: string) {
    return this.remarks.remove(req.user, id);
  }

  @Post(':id/read')
  @ApiOperation({ summary: 'Caregiver: mark a remark read (the family and the office see who read it)' })
  read(@Req() req: Req, @Param('id') id: string) {
    return this.remarks.markRead(req.user, id);
  }
}

@ApiTags('Daily Care')
@ApiBearerAuth()
@Roles(UserRole.STAFF)
@Controller({ path: 'staff/care', version: '1' })
export class StaffCareController {
  constructor(
    private readonly handovers: HandoverService,
    private readonly care: CarePlanService,
    private readonly cook: CookService,
    private readonly instructions: InstructionsService,
    private readonly updates: ClientUpdatesService,
    private readonly score: ScoreService,
  ) {}

  @Post('handovers')
  @ApiOperation({ summary: 'R6: leave a handover note for the next caregiver: { placement_id, text, section? } (section defaults to now by the clock)' })
  @ApiBody({ schema: { type: 'object', example: { placement_id: '<placement id>', text: 'Ate little at lunch. BP 150/95 at 4 pm, told the family.' } } })
  createHandover(@Req() req: Req, @Body() body: Record<string, unknown>) {
    return this.handovers.create(req.user, body);
  }

  @Post('handovers/:id/read')
  @ApiOperation({ summary: 'R6: mark a handover note read' })
  readHandover(@Req() req: Req, @Param('id') id: string) {
    return this.handovers.markRead(req.user, id);
  }

  @Get('today')
  @ApiOperation({ summary: "Caretaker: today's checklist and report for each active placement" })
  today(@Req() req: Req) {
    return this.care.staffToday(req.user);
  }

  @Post('allergy-ack')
  @ApiOperation({ summary: "Caretaker or cook: I read today's food chart. { placement_id, profile_version } — once a day and again after every profile change (409 if the version is old)." })
  allergyAck(@Req() req: Req, @Body() body: Record<string, unknown>) {
    return this.cook.acknowledgeAllergies(req.user, body);
  }

  @Post('tasks/:id/not-consumed')
  @ApiOperation({ summary: 'Meal not eaten: { reason: NAUSEA | REFUSED | FASTING | OTHER, notes? (required for OTHER), photo_file_ids? }. The family is told.' })
  notConsumed(@Req() req: Req, @Param('id') id: string, @Body() body: Record<string, unknown>) {
    return this.care.notConsumed(req.user, id, body);
  }

  @Post('tasks/:id/done')
  @ApiOperation({ summary: 'Tick a task. Vitals need value: BP {systolic, diastolic} or {value}. Meals: consumption FULL | PARTIAL (default FULL). Optional notes, photo_file_ids[]. Proof: the task\'s own tagged uploads are checked against its rule — 400 when care.proof_required is on and something is missing, else flagged PARTIAL_PROOF. Done after the window → LATE.' })
  done(@Req() req: Req, @Param('id') id: string, @Body() body: Record<string, unknown>) {
    return this.care.markDone(req.user, id, body);
  }

  @Get('score')
  @ApiOperation({ summary: 'Caretaker: my completion score per household per day' })
  @ApiQuery({ name: 'from', required: false })
  @ApiQuery({ name: 'to', required: false })
  myScore(@Req() req: Req, @Query() q: { from?: string; to?: string }) {
    return this.score.staffScore(req.user, q.from, q.to);
  }

  @Post('tasks/:id/ack')
  @ApiOperation({ summary: 'Reminder seen: stops the repeat reminders for this task (medicine / vital). Sets acknowledged_at.' })
  ackTask(@Req() req: Req, @Param('id') id: string) {
    return this.care.acknowledge(req.user, id);
  }

  @Post('tasks/:id/skip')
  @ApiOperation({ summary: 'Skip a task (reason required — the family sees it)' })
  skip(@Req() req: Req, @Param('id') id: string, @Body() body: Record<string, unknown>) {
    return this.care.skip(req.user, id, body);
  }

  @Put('daily-report')
  @ApiOperation({ summary: "Today's (or yesterday's) report. { placement_id, date?, meals[{meal, description, quantity}], fluid_intake_ml, sleep, mood, hygiene{}, notes, photo_file_ids[] }" })
  report(@Req() req: Req, @Body() body: Record<string, unknown>) {
    return this.care.saveReport(req.user, body);
  }

  @Get('cook/today')
  @ApiOperation({ summary: "Cook: today's menu per meal, the food profile, ratings — per active placement" })
  cookToday(@Req() req: Req) {
    return this.cook.cookToday(req.user);
  }

  @Post('cook/menu-suggestions')
  @ApiOperation({ summary: 'Switched off — only the family sets the menu (always 403).' })
  suggest() {
    return this.cook.suggestMenu();
  }

  @Post('cook/meals')
  @ApiOperation({ summary: 'Cook: log a meal. { placement_id, date?, meal, dishes: [{ name, spice_level?, photo_file_id? }], servings?, notes? }' })
  logMeal(@Req() req: Req, @Body() body: Record<string, unknown>) {
    return this.cook.logMeal(req.user, body);
  }

  @Get('instructions')
  @ApiOperation({ summary: 'Instructions sent to me (not cancelled), newest first' })
  myInstructions(@Req() req: Req, @Query('status') status?: string) {
    return this.instructions.listForStaff(req.user, status);
  }

  @Post('instructions/:id/ack')
  @ApiOperation({ summary: 'Acknowledge — the staff member has read the instruction' })
  ack(@Req() req: Req, @Param('id') id: string) {
    return this.instructions.acknowledge(req.user, id);
  }

  @Post('instructions/:id/done')
  @ApiOperation({ summary: 'Mark done (one-time instructions only)' })
  doneIns(@Req() req: Req, @Param('id') id: string, @Body() body: Record<string, unknown>) {
    return this.instructions.done(req.user, id, body);
  }

  @Post('instructions/:id/refuse')
  @ApiOperation({ summary: 'Refuse as outside the job — opens a Right-to-Refuse case for the RM. { reason }' })
  refuse(@Req() req: Req, @Param('id') id: string, @Body() body: Record<string, unknown>) {
    return this.instructions.refuse(req.user, id, body);
  }

  @Get('client-updates')
  @ApiOperation({ summary: 'Everything the family sent (care plan, food profile, menu, instructions, meal ratings), newest first, with what changed' })
  @ApiQuery({ name: 'placement_id', required: false })
  @ApiQuery({ name: 'unread', required: false, description: 'true = only not yet acknowledged' })
  feed(@Req() req: Req, @Query() q: { placement_id?: string; unread?: string }) {
    return this.updates.feed(req.user, q);
  }

  @Get('client-updates/unread-count')
  @ApiOperation({ summary: 'Badge count for the home screen card' })
  unread(@Req() req: Req) {
    return this.updates.unreadCount(req.user);
  }

  @Post('client-updates/:type/:id/ack')
  @ApiOperation({ summary: 'Mark as read. type: CARE_PLAN | FOOD_PROFILE | MENU | INSTRUCTION | MEAL_FEEDBACK' })
  ackUpdate(@Req() req: Req, @Param('type') type: string, @Param('id') id: string) {
    return this.updates.ack(req.user, type, id);
  }
}

/** RM/BM: the compliance board and refused instructions. */
@ApiTags('RM Operations', 'Daily Care')
@ApiBearerAuth()
@Roles(UserRole.RM, UserRole.BM, UserRole.ADMIN)
@Controller({ path: 'rm/care', version: '1' })
export class RmCareController {
  constructor(
    private readonly updates: ClientUpdatesService,
    private readonly instructions: InstructionsService,
    private readonly care: CarePlanService,
    private readonly cook: CookService,
    private readonly review: ReviewService,
    private readonly score: ScoreService,
    private readonly readiness: SiteReadinessService,
  ) {}

  @Get('site-readiness')
  @ApiOperation({ summary: 'R7: before the "tasks only at the house" switch goes on — homes with no saved pin, or whose check-ins are mostly far from it (14 days)' })
  siteReadiness(@Req() req: Req) {
    return this.readiness.report(req.user);
  }

  @Get('staff/:staffId/accountability')
  @ApiOperation({ summary: "One staff member's score per day per household, flagged tasks and the RM's decisions. Max 31 days." })
  @ApiQuery({ name: 'from', required: false })
  @ApiQuery({ name: 'to', required: false })
  accountability(@Req() req: Req, @Param('staffId') staffId: string, @Query() q: { from?: string; to?: string }) {
    return this.score.accountability(req.user, staffId, q.from, q.to);
  }

  @Get('review')
  @ApiOperation({ summary: 'Proof review queue in your scope: flagged, missed and skipped tasks with their photos and flags. Default status PENDING, last 7 days.' })
  @ApiQuery({ name: 'status', required: false, enum: ['PENDING', 'APPROVED', 'ESCALATED', 'EXCEPTION', 'ALL'] })
  @ApiQuery({ name: 'type', required: false, enum: ['MEDICATION', 'MEAL', 'BATH', 'ACTIVITY', 'VITAL', 'PATIENT_CHECKIN', 'NIGHT_CHECK'] })
  @ApiQuery({ name: 'from', required: false })
  @ApiQuery({ name: 'to', required: false })
  reviewQueue(@Req() req: Req, @Query() q: { status?: string; type?: string; from?: string; to?: string }) {
    return this.review.queue(req.user, q);
  }

  @Post('tasks/:id/review')
  @ApiOperation({ summary: '{ action: APPROVE | ESCALATE | EXCEPTION, note } — note required for ESCALATE (→ escalation + BM notified) and EXCEPTION (task leaves the score).' })
  reviewTask(@Req() req: Req, @Param('id') id: string, @Body() body: Record<string, unknown>) {
    return this.review.review(req.user, id, body);
  }

  @Get('placements/:pid/proof-overrides')
  @ApiOperation({ summary: "This placement's proof overrides and the resulting rules" })
  overrides(@Req() req: Req, @Param('pid') pid: string) {
    return this.review.overrides(req.user, pid);
  }

  @Post('placements/:pid/proof-overrides')
  @ApiOperation({ summary: '{ task_type, extra_photos: 1–3, note } — ask for more photos of one task type here. Replaces the active one for that type.' })
  addOverride(@Req() req: Req, @Param('pid') pid: string, @Body() body: Record<string, unknown>) {
    return this.review.addOverride(req.user, pid, body);
  }

  @Delete('placements/:pid/proof-overrides/:id')
  @ApiOperation({ summary: 'Switch an override off (kept for the record)' })
  removeOverride(@Req() req: Req, @Param('pid') pid: string, @Param('id') id: string) {
    return this.review.removeOverride(req.user, pid, id);
  }

  @Put('clients/:id/food-profile')
  @ApiOperation({ summary: "RM/BM/Admin write a household's food profile (D1). Same body as PUT /client/food-profile plus texture, intolerances[], food_med_interactions[], restricted[], medical_diet_notes, no_known_allergies. The staff must acknowledge it again; the family is told." })
  saveFoodProfile(@Req() req: Req, @Param('id') id: string, @Body() body: Record<string, unknown>) {
    return this.cook.saveProfileForRm(req.user, id, body);
  }

  @Get('alerts')
  @ApiOperation({ summary: 'Missed medicine doses from today and yesterday still waiting for review, in your scope (the dashboard banner)' })
  alerts(@Req() req: Req) {
    return this.care.alerts(req.user);
  }

  @Get('compliance')
  @ApiOperation({ summary: 'One row per active care/cook placement: today, missed doses, vital alerts, rating, instructions — RED/AMBER/GREEN' })
  compliance(@Req() req: Req) {
    return this.updates.compliance(req.user);
  }

  @Get('instructions/refused')
  @ApiOperation({ summary: 'Refused instructions waiting for a decision, each with the placement scope of work' })
  refused(@Req() req: Req) {
    return this.instructions.refusedQueue(req.user);
  }

  @Post('instructions/:id/decide')
  @ApiOperation({ summary: '{ decision: UPHELD (staff was right) | OVERTURNED (part of the job), note }' })
  decide(@Req() req: Req, @Param('id') id: string, @Body() body: Record<string, unknown>) {
    return this.instructions.decide(req.user, id, body);
  }
}

/** The dish dropdown — search the list (and, for a client, their own dishes). */
@ApiTags('Daily Care')
@ApiBearerAuth()
@Roles(...ALL)
@Controller({ path: 'care/dishes', version: '1' })
export class DishesController {
  constructor(private readonly catalog: MenuCatalogService) {}

  @Get()
  @ApiOperation({ summary: 'Search dishes. A client gets only what their food-profile diet allows, their regions and the asked meal first. can_add=true → offer "+ Add as my dish".' })
  @ApiQuery({ name: 'q', required: false, description: 'Part of the name' })
  @ApiQuery({ name: 'meal', required: false, enum: ['BREAKFAST', 'LUNCH', 'SNACKS', 'DINNER'] })
  @ApiQuery({ name: 'category', required: false })
  @ApiQuery({ name: 'diet', required: false, enum: ['VEG', 'EGG', 'NON_VEG'] })
  @ApiQuery({ name: 'region', required: false })
  @ApiQuery({ name: 'limit', required: false, description: 'Default 50, max 100' })
  search(@Req() req: Req, @Query() q: { q?: string; meal?: string; category?: string; diet?: string; region?: string; limit?: string }) {
    return this.catalog.search(req.user, q);
  }
}

/** Where staff checked in/out, on a map. */
@ApiTags('RM Operations', 'Daily Care')
@ApiBearerAuth()
@Roles(UserRole.RM, UserRole.BM, UserRole.ADMIN)
@Controller({ path: 'rm', version: '1' })
export class RmCheckinsController {
  constructor(private readonly checkins: CheckinsService) {}

  @Get('checkins')
  @ApiOperation({ summary: 'Check-ins/outs of one day (IST, default today) with distance from the client home; far = over 300 m' })
  @ApiQuery({ name: 'date', required: false, example: '2026-10-14' })
  @ApiQuery({ name: 'branch_id', required: false, description: 'Admin only' })
  list(@Req() req: Req, @Query() q: { date?: string; branch_id?: string }) {
    return this.checkins.list(req.user, q);
  }

  @Patch('clients/:id/home-location')
  @ApiOperation({ summary: 'Set the home of a client on the map: { lat, lng }' })
  setHome(@Req() req: Req, @Param('id') id: string, @Body() body: Record<string, unknown>) {
    return this.checkins.setClientHome(req.user, id, body);
  }
}

/** Admin: the care.* switches and numbers (CARE_PROOF_PLAN.md §3.1, D14). */
@ApiTags('Admin', 'Daily Care')
@ApiBearerAuth()
@Roles(UserRole.ADMIN)
@Controller({ path: 'admin/care-settings', version: '1' })
export class AdminCareSettingsController {
  constructor(private readonly settings: CareSettingsService) {}

  @Get()
  @ApiOperation({ summary: 'Every care setting with its label, current value and default, plus the last 50 changes' })
  get() {
    return this.settings.forAdmin();
  }

  @Put()
  @ApiOperation({ summary: 'Change some settings: { proof_required: true, gps_radius_m: 250, ... }. Each change is logged.' })
  @ApiBody({ schema: { type: 'object', example: { proof_required: false, missed_after_min: 30 } } })
  update(@Req() req: Req, @Body() body: Record<string, unknown>) {
    return this.settings.update(req.user, body);
  }
}

@ApiTags('Daily Care · Admin')
@ApiBearerAuth()
@Roles(UserRole.ADMIN)
@Controller({ path: 'admin/care-scores', version: '1' })
export class AdminCareScoresController {
  constructor(private readonly score: ScoreService) {}

  @Post('run')
  @ApiOperation({ summary: "Run a score job now: refresh (today's live scores), freeze (close and freeze `date`, default yesterday, then check 3-day streaks) or summary (send the family's daily summary for `date`, once per placement)" })
  @ApiBody({ schema: { type: 'object', example: { job: 'freeze', date: '2026-12-08' } } })
  run(@Body() body: { job?: string; date?: string }) {
    const date = body?.date ? parseDate(body.date) : undefined;
    if (body?.job === 'refresh') return this.score.refreshToday();
    if (body?.job === 'freeze') return this.score.freezeYesterday(date);
    if (body?.job === 'summary') return this.score.sendSummaries(date ?? istNow().date);
    throw new BadRequestException('job must be refresh, freeze or summary.');
  }
}
