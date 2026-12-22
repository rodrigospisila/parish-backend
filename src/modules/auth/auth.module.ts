import { Module } from '@nestjs/common';
import { JwtModule } from '@nestjs/jwt';
import { PassportModule } from '@nestjs/passport';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { AuthService } from './auth.service';
import { OtpService } from './otp.service';
import { PasswordResetService } from './password-reset.service';
import { LoginAttemptsService } from './login-attempts.service';
import { AuthCleanupService } from './auth-cleanup.service';
import { AuthController } from './auth.controller';
import { JwtStrategy } from './strategies/jwt.strategy';
import { MembersModule } from '../members/members.module';
import { MessagingModule } from '../messaging/messaging.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { SessionSecurityService } from './session-security.service';
import { SecurityController } from './security.controller';
import { ConsentsModule } from '../consents/consents.module';

@Module({
  imports: [
    PassportModule,
    MembersModule,
    MessagingModule,
    ConsentsModule,
    // Alertas de novo dispositivo (push) — D4.7
    NotificationsModule,
    JwtModule.registerAsync({
      imports: [ConfigModule],
      useFactory: async (configService: ConfigService) => ({
        secret: configService.get('JWT_SECRET'),
        signOptions: {
          expiresIn: configService.get('JWT_EXPIRES_IN') || '1d',
        },
      }),
      inject: [ConfigService],
    }),
  ],
  controllers: [AuthController, SecurityController],
  providers: [AuthService, OtpService, PasswordResetService, LoginAttemptsService, JwtStrategy, SessionSecurityService, AuthCleanupService],
  // Reautenticação (senha + freio da conta) da exclusão da própria conta e
  // celular verificado por SMS na correção dos próprios dados — UsersModule
  exports: [AuthService, SessionSecurityService, LoginAttemptsService, OtpService],
})
export class AuthModule {}

