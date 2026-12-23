import { Controller, Post, Put, Get, Delete, Body, Param, HttpCode, HttpStatus, Logger, Ip, Headers } from '@nestjs/common';
import { ApiTags, ApiOperation, ApiBearerAuth } from '@nestjs/swagger';
import { z } from 'zod';
import { AuthService } from './auth.service';
import { ZodValidationPipe } from '../../common/pipes/zod-validation.pipe';
import { Public } from '../../common/decorators/public.decorator';
import { CurrentUser, JwtPayload } from '../../common/decorators/current-user.decorator';
import {
  LoginSchema, LoginDto,
  PinLoginSchema, PinLoginDto,
  PinVerifySchema, PinVerifyDto,
  RefreshTokenSchema, RefreshTokenDto,
  ChangePinSchema, ChangePinDto,
} from './dto/auth.dto';
import {
  ForgotCredentialSchema, ForgotCredentialDto,
  ResetCredentialSchema, ResetCredentialDto,
} from './dto/auth-recovery.dto';

const ChangePasswordSchema = z.object({
  currentPassword: z.string().min(6),
  newPassword: z.string().min(8, 'New password must be at least 8 characters'),
});
type ChangePasswordDto = z.infer<typeof ChangePasswordSchema>;

@ApiTags('auth')
@Controller('auth')
export class AuthController {
  private readonly logger = new Logger(AuthController.name);
  constructor(private readonly authService: AuthService) {}

  @Public()
  @Post('login')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Email + password login (manager/owner portal)' })
  login(
    @Body(new ZodValidationPipe(LoginSchema)) dto: LoginDto,
    @Ip() ip: string,
    @Headers('user-agent') userAgent?: string,
  ) {
    return this.authService.login(dto, { ip, userAgent });
  }

  @Public()
  @Post('pin-login')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'PIN login — POS cashier touchscreen login' })
  pinLogin(
    @Body(new ZodValidationPipe(PinLoginSchema)) dto: PinLoginDto,
    @Ip() ip: string,
    @Headers('user-agent') userAgent?: string,
  ) {
    return this.authService.pinLogin(dto, { ip, userAgent });
  }

  @Public()
  @Post('pin-verify')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Verify manager PIN for overrides (no token issued)' })
  verifyPin(@Body(new ZodValidationPipe(PinVerifySchema)) dto: PinVerifyDto) {
    return this.authService.verifyPin(dto);
  }

  @Public()
  @Post('refresh')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Refresh access token' })
  refresh(
    @Body(new ZodValidationPipe(RefreshTokenSchema)) dto: RefreshTokenDto,
    @Ip() ip: string,
    @Headers('user-agent') userAgent?: string,
  ) {
    return this.authService.refresh(dto.refreshToken, { ip, userAgent });
  }

  @Public()
  @Post('logout')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Revoke refresh token' })
  logout(@Body(new ZodValidationPipe(RefreshTokenSchema)) dto: RefreshTokenDto) {
    return this.authService.logout(dto.refreshToken);
  }

  // ── Current account ───────────────────────────────────────────────────────

  @Get('me')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Current signed-in staff account and status' })
  me(@CurrentUser() user: JwtPayload) {
    return this.authService.me(user.sub);
  }

  // ── Sessions: one per device, managed from the phone ──────────────────────

  @Get('sessions')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'List the live signed-in devices for this account' })
  sessions(@CurrentUser() user: JwtPayload) {
    return this.authService.listSessions(user.sub, user.sid);
  }

  @Delete('sessions/:id')
  @ApiBearerAuth()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Sign out one device by session id' })
  revokeSession(@CurrentUser() user: JwtPayload, @Param('id') id: string) {
    return this.authService.revokeSession(user.sub, id);
  }

  @Post('sessions/revoke-others')
  @ApiBearerAuth()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Sign out every device except this one' })
  revokeOtherSessions(@CurrentUser() user: JwtPayload) {
    return this.authService.revokeOtherSessions(user.sub, user.sid);
  }

  @Put('change-pin')
  @ApiBearerAuth()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Change user PIN' })
  changePin(
    @CurrentUser() user: JwtPayload,
    @Body(new ZodValidationPipe(ChangePinSchema)) dto: ChangePinDto,
  ) {
    return this.authService.changePin(user.sub, user.storeId, dto);
  }

  @Put('change-password')
  @ApiBearerAuth()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Change user password (requires current password)' })
  changePassword(
    @CurrentUser() user: JwtPayload,
    @Body(new ZodValidationPipe(ChangePasswordSchema)) dto: ChangePasswordDto,
  ) {
    return this.authService.changePassword(user.sub, user.storeId, dto);
  }

  @Public()
  @Post('forgot-pin')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Request OTP to reset PIN' })
  async forgotPin(@Body(new ZodValidationPipe(ForgotCredentialSchema)) dto: ForgotCredentialDto) {
    this.logger.log(`[forgot-pin] Request for email: ${dto.email}`);
    const result = await this.authService.forgotCredential(dto.email, 'pin');
    this.logger.log(`[forgot-pin] OTP dispatched for: ${dto.email}`);
    return result;
  }

  @Public()
  @Post('reset-pin')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Reset PIN with OTP' })
  async resetPin(@Body(new ZodValidationPipe(ResetCredentialSchema)) dto: ResetCredentialDto) {
    this.logger.log(`[reset-pin] Attempt for email: ${dto.email}`);
    const result = await this.authService.resetCredential(dto.email, dto.otpCode, dto.newSecret, 'pin');
    this.logger.log(`[reset-pin] Success for email: ${dto.email}`);
    return result;
  }

  @Public()
  @Post('forgot-password')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Request OTP to reset Password' })
  async forgotPassword(@Body(new ZodValidationPipe(ForgotCredentialSchema)) dto: ForgotCredentialDto) {
    this.logger.log(`[forgot-password] Request for email: ${dto.email}`);
    const result = await this.authService.forgotCredential(dto.email, 'password');
    this.logger.log(`[forgot-password] OTP dispatched for: ${dto.email}`);
    return result;
  }

  @Public()
  @Post('reset-password')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Reset Password with OTP' })
  async resetPassword(@Body(new ZodValidationPipe(ResetCredentialSchema)) dto: ResetCredentialDto) {
    this.logger.log(`[reset-password] Attempt for email: ${dto.email}`);
    const result = await this.authService.resetCredential(dto.email, dto.otpCode, dto.newSecret, 'password');
    this.logger.log(`[reset-password] Success for email: ${dto.email}`);
    return result;
  }
}
