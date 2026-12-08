import { Controller, Get, Post, Body, Param, Patch, Delete } from '@nestjs/common';
import { ApiTags, ApiOperation, ApiBearerAuth } from '@nestjs/swagger';
import { PayrollService } from './payroll.service';
import { CurrentUser, JwtPayload } from '../../common/decorators/current-user.decorator';
import { Roles } from '../../common/decorators/roles.decorator';

@ApiTags('payroll')
@ApiBearerAuth()
@Controller('payroll')
export class PayrollController {
  constructor(private readonly payrollService: PayrollService) {}

  @ApiOperation({ summary: 'List payroll cycles for the callers store' })
  @Get('cycles')
  getCycles(@CurrentUser() user: JwtPayload) {
    return this.payrollService.getCycles(user.storeId);
  }

  @ApiOperation({ summary: 'Create a payroll cycle for a month/year (manager/owner)' })
  @Post('cycles')
  @Roles('manager', 'owner')
  createCycle(
    @Body() body: { periodMonth: number; periodYear: number },
    @CurrentUser() user: JwtPayload,
  ) {
    return this.payrollService.createCycle(user.storeId, {
      ...body,
      processedById: user.sub,
    });
  }

  @ApiOperation({ summary: 'Get a payroll cycle with its payslips' })
  @Get('cycles/:id')
  getCycleById(@Param('id') id: string, @CurrentUser() user: JwtPayload) {
    return this.payrollService.getCycleById(id, user.storeId);
  }

  @ApiOperation({ summary: 'Finalize a payroll cycle — locks payslips from further edits (manager/owner)' })
  @Post('cycles/:id/finalize')
  @Roles('manager', 'owner')
  finalizeCycle(@Param('id') id: string, @CurrentUser() user: JwtPayload) {
    return this.payrollService.finalizeCycle(id, user.sub, user.storeId);
  }

  @ApiOperation({ summary: 'Mark an entire payroll cycle as paid (manager/owner)' })
  @Post('cycles/:id/pay')
  @Roles('manager', 'owner')
  markCyclePaid(@Param('id') id: string, @CurrentUser() user: JwtPayload) {
    return this.payrollService.markCyclePaid(id, user.sub, user.storeId);
  }

  @ApiOperation({ summary: 'Create a payslip inside a cycle — always scoped to the callers store (manager/owner)' })
  @Post('payslips')
  @Roles('manager', 'owner')
  createPayslip(@Body() body: { cycleId: string; payslipData: any }, @CurrentUser() user: JwtPayload) {
    // Security: payslips are created in the callers store only
    return this.payrollService.createPayslip(body.cycleId, {
      ...body.payslipData,
      storeId: user.storeId,
    });
  }

  @ApiOperation({ summary: 'Update a payslip line items or amounts (manager/owner)' })
  @Patch('payslips/:id')
  @Roles('manager', 'owner')
  updatePayslip(@Param('id') id: string, @Body() body: any, @CurrentUser() user: JwtPayload) {
    return this.payrollService.updatePayslip(id, body, user.storeId);
  }

  @ApiOperation({ summary: 'Delete a payslip from an unfinalized cycle (manager/owner)' })
  @Delete('payslips/:id')
  @Roles('manager', 'owner')
  deletePayslip(@Param('id') id: string, @CurrentUser() user: JwtPayload) {
    return this.payrollService.deletePayslip(id, user.storeId);
  }

  @ApiOperation({ summary: 'Mark a single payslip as paid with method/reference (manager/owner)' })
  @Post('payslips/:id/pay')
  @Roles('manager', 'owner')
  markPayslipPaid(
    @Param('id') id: string,
    @Body() body: { paymentMethod?: string; paymentReference?: string; notes?: string } | undefined,
    @CurrentUser() user: JwtPayload,
  ) {
    return this.payrollService.markPayslipPaid(id, body ?? {}, user.sub, user.storeId);
  }
}
