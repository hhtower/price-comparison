import { BadRequestException, Body, Controller, Get, HttpCode, Inject, Post, Req, Res, UseGuards, ValidationPipe } from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { expiredSessionCookie, readSessionToken, sessionCookie } from './auth-cookies.js';
import { AuthGuard } from './auth.guard.js';
import { AuthService } from './auth.service.js';
import { ChangePasswordDto, LoginDto } from './dto/login.dto.js';
import { analyticsClientIp } from '../analytics/analytics-network.js';
import { RATE_LIMIT_STORE, RateLimitExceededException, type RateLimitStore } from '../common/rate-limit.guard.js';
import { StructuredLogger } from '../observability/request-context.js';

interface AuthenticatedRequest extends FastifyRequest {
  user?: { userId: string };
}

@Controller({ path: 'auth', version: '1' })
export class AuthController {
  constructor(@Inject(AuthService) private readonly auth: AuthService,
    @Inject(RATE_LIMIT_STORE) private readonly limits: RateLimitStore,
    @Inject(StructuredLogger) private readonly logger: StructuredLogger) {}

  private async secure(request: FastifyRequest, reply: FastifyReply, action: 'login' | 'change' | 'revoke',
    otp: string | undefined, run: () => Promise<string>) {
    const ip = analyticsClientIp(request) ?? 'unknown';
    const device = request.headers['user-agent']?.slice(0, 180) ?? 'unknown';
    const event = { action, ip, recovery: otp?.length === 32 };
    try {
      if (request.headers['sec-fetch-site'] && request.headers['sec-fetch-site'] !== 'same-origin') throw new BadRequestException();
      if (action !== 'revoke') {
        const limit = await this.limits.hit(`admin-auth:${process.env.AUTH_SESSION_KEY_PREFIX ?? ''}:${ip}`, 300_000);
        if (limit.count > 6) {
          reply.header('retry-after', String(Math.ceil(limit.retryAfterMs / 1000)));
          throw new RateLimitExceededException();
        }
      }
      reply.header('set-cookie', [await run()]);
    } catch (error) {
      this.logger.warn('admin_security', { ...event, device, result: error instanceof RateLimitExceededException ? 'limited' : 'failed' });
      throw error;
    }
    this.logger.log('admin_security', { ...event, device, result: 'success' });
    void this.auth.onSecurityEvent?.(event).catch(() => this.logger.warn('admin_notification_failed', { action }));
    return { ok: true };
  }

  @Post('login')
  @HttpCode(200)
  login(@Body(new ValidationPipe({ expectedType: LoginDto, transform: true, whitelist: true, forbidNonWhitelisted: true })) body: LoginDto,
    @Req() request: FastifyRequest, @Res({ passthrough: true }) response: FastifyReply) {
    return this.secure(request, response, 'login', body.otp, async () => {
      const session = await this.auth.login(body.password, body.otp);
      return sessionCookie(session.token);
    });
  }

  @Post('password')
  @HttpCode(200)
  @UseGuards(AuthGuard)
  changePassword(@Body(new ValidationPipe({ expectedType: ChangePasswordDto, transform: true, whitelist: true, forbidNonWhitelisted: true })) body: ChangePasswordDto,
    @Req() request: FastifyRequest, @Res({ passthrough: true }) response: FastifyReply) {
    return this.secure(request, response, 'change', body.otp, async () => {
      if (body.newPassword === body.password) throw new BadRequestException('新密码与当前密码相同');
      await this.auth.changePassword(body.password, body.otp, body.newPassword);
      return expiredSessionCookie();
    });
  }

  @Post('logout-all')
  @HttpCode(200)
  @UseGuards(AuthGuard)
  logoutAll(@Req() request: FastifyRequest, @Res({ passthrough: true }) response: FastifyReply) {
    return this.secure(request, response, 'revoke', undefined, async () => {
      await this.auth.logoutAll();
      return expiredSessionCookie();
    });
  }

  @Post('logout')
  @HttpCode(200)
  async logout(@Req() request: AuthenticatedRequest, @Res({ passthrough: true }) response: FastifyReply): Promise<{ ok: true }> {
    const token = readSessionToken(request.headers.cookie);
    await this.auth.logout(token);
    response.header('set-cookie', [expiredSessionCookie()]);
    return { ok: true };
  }

  @Get('me')
  @UseGuards(AuthGuard)
  me(@Req() request: AuthenticatedRequest): { userId: string } {
    return { userId: request.user!.userId };
  }
}
