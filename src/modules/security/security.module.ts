import { Global, Module } from '@nestjs/common';
import { APP_INTERCEPTOR } from '@nestjs/core';
import { SecurityController } from './security.controller';
import { SecurityPolicyService } from './security-policy.service';
import { SensitiveDataInterceptor } from './sensitive-data.interceptor';

/**
 * HRMS P0 security foundation: the security policy (2FA roles, short sessions,
 * who sees Aadhaar/PAN/bank in full) and the global masking interceptor.
 * Global so auth and later HRMS modules can read the policy.
 */
@Global()
@Module({
  controllers: [SecurityController],
  providers: [SecurityPolicyService, { provide: APP_INTERCEPTOR, useClass: SensitiveDataInterceptor }],
  exports: [SecurityPolicyService],
})
export class SecurityModule {}
