import {
  Body,
  Controller,
  Get,
  Header,
  Param,
  Patch,
  Post,
  Put,
  Req,
  UseGuards,
} from '@nestjs/common';
import type { Request } from 'express';

import { AdminGuard } from '../auth/admin.guard';
import { CustomerGuard } from '../auth/customer.guard';
import { SessionGuard } from '../auth/session.guard';
import type { SessionUser } from '../auth/session.serializer';
import type { CustomOrderBrief } from './entities/custom-order.entity';
import { CustomOrdersService } from './custom-orders.service';

const uid = (req: Request) => (req as Request & { user: SessionUser }).user.id;

/** Made-to-order servers — client side. */
@Controller('api/custom-orders')
export class CustomOrdersController {
  constructor(private readonly orders: CustomOrdersService) {}

  /** Public: price and what's included, for the landing/offer page. */
  @Get('offer')
  @Header('Cache-Control', 'no-store')
  offer() {
    return this.orders.price();
  }

  @Post('checkout')
  @UseGuards(SessionGuard, CustomerGuard)
  checkout(@Req() req: Request) {
    return this.orders.checkout(uid(req));
  }

  @Get()
  @UseGuards(SessionGuard, CustomerGuard)
  @Header('Cache-Control', 'no-store')
  mine(@Req() req: Request) {
    return this.orders.mine(uid(req));
  }

  @Get('my-servers')
  @UseGuards(SessionGuard, CustomerGuard)
  @Header('Cache-Control', 'no-store')
  myServers(@Req() req: Request) {
    return this.orders.ownedGuilds(uid(req));
  }

  @Get(':id')
  @UseGuards(SessionGuard, CustomerGuard)
  @Header('Cache-Control', 'no-store')
  one(@Req() req: Request, @Param('id') id: string) {
    return this.orders.getForClient(id, uid(req));
  }

  @Put(':id/brief')
  @UseGuards(SessionGuard, CustomerGuard)
  brief(
    @Req() req: Request,
    @Param('id') id: string,
    @Body() body: Partial<CustomOrderBrief>,
  ) {
    return this.orders.submitBrief(id, uid(req), body ?? {});
  }

  @Post(':id/approve')
  @UseGuards(SessionGuard, CustomerGuard)
  approve(@Req() req: Request, @Param('id') id: string) {
    return this.orders.approve(id, uid(req));
  }

  @Post(':id/changes')
  @UseGuards(SessionGuard, CustomerGuard)
  changes(
    @Req() req: Request,
    @Param('id') id: string,
    @Body() body: { note?: string },
  ) {
    return this.orders.requestChanges(id, uid(req), body?.note ?? '');
  }
}

/** Made-to-order servers — owner panel. */
@Controller('api/admin/custom-orders')
@UseGuards(SessionGuard, AdminGuard)
export class AdminCustomOrdersController {
  constructor(private readonly orders: CustomOrdersService) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  list() {
    return this.orders.listAll();
  }

  @Patch(':id')
  update(
    @Param('id') id: string,
    @Body()
    body: {
      status?: string;
      adminNote?: string | null;
      messageToClient?: string | null;
      templateId?: string | null;
    },
  ) {
    return this.orders.adminUpdate(id, body ?? {});
  }

  @Post(':id/ready')
  ready(@Param('id') id: string) {
    return this.orders.markReady(id);
  }

  /** Client owns the finished server → gift premium and close the order. */
  @Post(':id/deliver')
  deliver(@Param('id') id: string, @Body() body: { guildId?: string }) {
    return this.orders.deliver(id, body?.guildId ?? '');
  }
}
