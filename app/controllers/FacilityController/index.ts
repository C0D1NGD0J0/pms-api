import fs from 'fs';
import { Response } from 'express';
import { t } from '@shared/languages';
import { httpStatusCodes } from '@utils/constants';
import { BadRequestError } from '@shared/customErrors';
import { AppRequest } from '@interfaces/utils.interface';
import { MediaUploadService } from '@services/mediaUpload/mediaUpload.service';
import { FacilityService, IRequestingUser } from '@services/facility/facility.service';

export class FacilityController {
  private readonly facilityService: FacilityService;
  private readonly mediaUploadService: MediaUploadService;

  constructor({
    facilityService,
    mediaUploadService,
  }: {
    facilityService: FacilityService;
    mediaUploadService: MediaUploadService;
  }) {
    this.facilityService = facilityService;
    this.mediaUploadService = mediaUploadService;
  }

  async scanMeterReading(req: AppRequest, res: Response): Promise<Response> {
    const { cuid, pid } = req.params;
    const { accountId, itemKey } = req.body;
    const file = req.scannedFiles?.[0];
    if (!file) {
      throw new BadRequestError({ message: t('facility.errors.meterPhotoRequired') });
    }

    // Read the image first: the upload below removes the temporary file
    const buffer = await fs.promises.readFile(file.path);
    const [photo] = await this.mediaUploadService.uploadRequestFiles(req, {
      resourceName: 'facility',
      resourceId: accountId,
      fieldName: 'meterPhoto',
      actorId: req.context.currentuser!.sub,
    });

    try {
      const data = await this.facilityService.scanMeterReading(
        cuid,
        pid,
        { accountId, itemKey },
        { buffer, mimeType: file.mimeType },
        photo?.key ? { key: photo.key, url: photo.url } : null,
        req.context.currentuser!.sub
      );
      return res.status(httpStatusCodes.OK).json({ success: true, data });
    } catch (error) {
      // The scan was refused (e.g. unit not on the wallet): don't leave the photo in storage
      if (photo) {
        await this.mediaUploadService
          .removeUploadedFiles([photo], { deleteAssets: true })
          .catch(() => undefined);
      }
      throw error;
    }
  }

  private requestingUser(req: AppRequest): IRequestingUser {
    const currentuser = req.context.currentuser!;
    return { sub: currentuser.sub, role: currentuser.client.role };
  }

  /** The PM's own on/off for the facility wallet (account settings). */
  async updateClientSetting(req: AppRequest, res: Response): Promise<Response> {
    const { cuid } = req.params;
    const data = await this.facilityService.updateClientSetting(cuid, req.body.enabled);
    return res
      .status(httpStatusCodes.OK)
      .json({ success: true, data, message: t('facility.success.clientSettingUpdated') });
  }

  async updatePropertySettings(req: AppRequest, res: Response): Promise<Response> {
    const { cuid, pid } = req.params;
    const data = await this.facilityService.updatePropertySettings(cuid, pid, req.body);
    return res
      .status(httpStatusCodes.OK)
      .json({ success: true, data, message: t('facility.success.settingsUpdated') });
  }

  async getClientSummary(req: AppRequest, res: Response): Promise<Response> {
    const { cuid } = req.params;
    const { from, to } = req.query as { from?: Date; to?: Date };
    const data = await this.facilityService.getClientSummary(cuid, this.requestingUser(req), {
      from,
      to,
    });
    return res.status(httpStatusCodes.OK).json({ success: true, data });
  }

  async getPropertySummary(req: AppRequest, res: Response): Promise<Response> {
    const { cuid, pid } = req.params;
    const { from, to } = req.query as { from?: Date; to?: Date };
    const data = await this.facilityService.getPropertySummary(
      cuid,
      pid,
      this.requestingUser(req),
      { from, to }
    );
    return res.status(httpStatusCodes.OK).json({ success: true, data });
  }

  async chargeUnits(req: AppRequest, res: Response): Promise<Response> {
    const { cuid, pid } = req.params;
    const data = await this.facilityService.chargeUnits(
      cuid,
      pid,
      req.body,
      req.context.currentuser!.sub
    );
    return res.status(httpStatusCodes.CREATED).json({
      success: true,
      data,
      message: t('facility.success.charged', { count: data.count }),
    });
  }

  async replaceChargeBatch(req: AppRequest, res: Response): Promise<Response> {
    const { cuid, pid, batchId } = req.params;
    const data = await this.facilityService.replaceChargeBatch(
      cuid,
      pid,
      batchId,
      req.body,
      req.context.currentuser!.sub
    );
    return res.status(httpStatusCodes.OK).json({
      success: true,
      data,
      message: t('facility.success.charged', { count: data.count }),
    });
  }

  async listChargeBatches(req: AppRequest, res: Response): Promise<Response> {
    const { cuid, pid } = req.params;
    const data = await this.facilityService.listChargeBatches(cuid, pid, this.requestingUser(req));
    return res.status(httpStatusCodes.OK).json({ success: true, data });
  }

  async sendTopUpReminder(req: AppRequest, res: Response): Promise<Response> {
    const { cuid, pid } = req.params;
    const data = await this.facilityService.sendTopUpReminder(
      cuid,
      pid,
      req.body.accountId,
      req.context.currentuser!.sub
    );
    return res
      .status(httpStatusCodes.OK)
      .json({ success: true, data, message: t('facility.success.reminderSent') });
  }

  async deleteChargeBatch(req: AppRequest, res: Response): Promise<Response> {
    const { cuid, pid, batchId } = req.params;
    await this.facilityService.deleteChargeBatch(cuid, pid, batchId, req.context.currentuser!.sub);
    return res
      .status(httpStatusCodes.OK)
      .json({ success: true, message: t('facility.success.batchDeleted') });
  }

  async getMeterReadingSheet(req: AppRequest, res: Response): Promise<Response> {
    const { cuid, pid } = req.params;
    const { itemKey } = req.query as { itemKey: string };
    const data = await this.facilityService.getMeterReadingSheet(
      cuid,
      pid,
      itemKey,
      this.requestingUser(req)
    );
    return res.status(httpStatusCodes.OK).json({ success: true, data });
  }

  async recordMeterReadings(req: AppRequest, res: Response): Promise<Response> {
    const { cuid, pid } = req.params;
    const data = await this.facilityService.recordMeterReadings(
      cuid,
      pid,
      req.body,
      req.context.currentuser!.sub
    );
    return res.status(httpStatusCodes.CREATED).json({
      success: true,
      data,
      message: t('facility.success.readingsRecorded', { count: data.count }),
    });
  }

  async getLeaseAccount(req: AppRequest, res: Response): Promise<Response> {
    const { cuid, luid } = req.params;
    const { page, limit } = req.query as { page?: number; limit?: number };
    const data = await this.facilityService.getLeaseAccount(cuid, luid, this.requestingUser(req), {
      page,
      limit,
    });
    return res.status(httpStatusCodes.OK).json({ success: true, data });
  }

  async getLeaseSummary(req: AppRequest, res: Response): Promise<Response> {
    const { cuid, luid } = req.params;
    const { from, to } = req.query as { from?: Date; to?: Date };
    const data = await this.facilityService.getLeaseSummary(cuid, luid, this.requestingUser(req), {
      from,
      to,
    });
    return res.status(httpStatusCodes.OK).json({ success: true, data });
  }

  async settleOnMoveOut(req: AppRequest, res: Response): Promise<Response> {
    const { cuid, luid } = req.params;
    const data = await this.facilityService.settleOnMoveOut(
      cuid,
      luid,
      req.context.currentuser!.sub
    );
    return res.status(httpStatusCodes.OK).json({ success: true, data });
  }

  async adjustBalance(req: AppRequest, res: Response): Promise<Response> {
    const { cuid, luid } = req.params;
    const data = await this.facilityService.adjustBalance(
      cuid,
      { luid },
      req.body,
      req.context.currentuser!.sub
    );
    return res
      .status(httpStatusCodes.CREATED)
      .json({ success: true, data, message: t('facility.success.adjusted') });
  }

  // ── Owner wallets (external unit owners, keyed by their unit's puid) ──────

  async getMyOwnedUnits(req: AppRequest, res: Response): Promise<Response> {
    const { cuid } = req.params;
    const data = await this.facilityService.getMyOwnedUnits(cuid, this.requestingUser(req));
    return res.status(httpStatusCodes.OK).json({ success: true, data });
  }

  async getOwnerAccount(req: AppRequest, res: Response): Promise<Response> {
    const { cuid, puid } = req.params;
    const { page, limit } = req.query as { page?: number; limit?: number };
    const data = await this.facilityService.getOwnerAccount(cuid, puid, this.requestingUser(req), {
      page,
      limit,
    });
    return res.status(httpStatusCodes.OK).json({ success: true, data });
  }

  async getOwnerSummary(req: AppRequest, res: Response): Promise<Response> {
    const { cuid, puid } = req.params;
    const { from, to } = req.query as { from?: Date; to?: Date };
    const data = await this.facilityService.getOwnerSummary(cuid, puid, this.requestingUser(req), {
      from,
      to,
    });
    return res.status(httpStatusCodes.OK).json({ success: true, data });
  }

  async adjustOwnerBalance(req: AppRequest, res: Response): Promise<Response> {
    const { cuid, puid } = req.params;
    const data = await this.facilityService.adjustBalance(
      cuid,
      { puid },
      req.body,
      req.context.currentuser!.sub
    );
    return res
      .status(httpStatusCodes.CREATED)
      .json({ success: true, data, message: t('facility.success.adjusted') });
  }

  async settleOwnerAccount(req: AppRequest, res: Response): Promise<Response> {
    const { cuid, puid } = req.params;
    const data = await this.facilityService.settleOwnerAccount(
      cuid,
      puid,
      req.context.currentuser!.sub
    );
    return res.status(httpStatusCodes.OK).json({ success: true, data });
  }

  async getUnitOwner(req: AppRequest, res: Response): Promise<Response> {
    const { cuid, puid } = req.params;
    const data = await this.facilityService.getUnitOwner(cuid, puid, this.requestingUser(req));
    return res.status(httpStatusCodes.OK).json({ success: true, data });
  }

  async updateOwnerBilling(req: AppRequest, res: Response): Promise<Response> {
    const { cuid, puid } = req.params;
    const data = await this.facilityService.updateOwnerBilling(
      cuid,
      puid,
      req.body,
      req.context.currentuser!.sub
    );
    return res
      .status(httpStatusCodes.OK)
      .json({ success: true, data, message: t('facility.success.ownerBillingUpdated') });
  }
}
