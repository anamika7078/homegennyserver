import { Global, Module } from '@nestjs/common';
import { PrismaModule } from '../../prisma/prisma.module';
import { UserProvisioningModule } from '../auth/user-provisioning.module';
import { EmployeesModule } from '../employees/employees.module';
import { HrmsController } from './hrms.controller';
import { HrmsSettingsService } from './hrms-settings.service';
import { EmployeeIdService } from './employee-id.service';
import { EmployeeMasterService } from './employee-master.service';
import { EmployeeBulkService } from './employee-bulk.service';

/** HRMS P1: Employee Master 2.0. Global so the older employees module can use the ID counter. */
@Global()
@Module({
  imports: [PrismaModule, UserProvisioningModule, EmployeesModule],
  controllers: [HrmsController],
  providers: [HrmsSettingsService, EmployeeIdService, EmployeeMasterService, EmployeeBulkService],
  exports: [HrmsSettingsService, EmployeeIdService, EmployeeMasterService],
})
export class HrmsModule {}
