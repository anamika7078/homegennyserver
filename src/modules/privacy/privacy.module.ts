import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { AdminAccountDeletionController, MyAccountDeletionController, PublicAccountDeletionController } from './privacy.controller';
import { PrivacyService } from './privacy.service';

/** Account deletion requests (QA R42, WP1.12). */
@Module({
  imports: [AuthModule],
  controllers: [MyAccountDeletionController, PublicAccountDeletionController, AdminAccountDeletionController],
  providers: [PrivacyService],
})
export class PrivacyModule {}
