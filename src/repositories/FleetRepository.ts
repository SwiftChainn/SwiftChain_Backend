import Fleet from '../models/Fleet';
import { IFleet, IMember } from '../interfaces/IFleet';
import { BaseRepository } from './BaseRepository';

/** Member roles that operate a fleet (see its streams), as opposed to driving for it. */
export const FLEET_OPERATOR_ROLES: ReadonlyArray<IMember['role']> = ['admin', 'viewer'];

/** Only what tenancy checks need; keeps fleet documents small on hot paths. */
const MEMBERSHIP_PROJECTION = 'ownerId members drivers isActive';

/**
 * Persistence gateway for fleets.
 *
 * Driver membership has two representations: `members` entries with the
 * `driver` role, and the legacy `drivers` array that invitation acceptance
 * still writes to. Queries here honour both.
 */
export class FleetRepository extends BaseRepository<IFleet> {
  constructor() {
    super(Fleet);
  }

  /** Active fleets the user operates: as owner, or as an admin/viewer member. */
  async findOperatedBy(userId: string): Promise<IFleet[]> {
    if (!this.isValidId(userId)) return [];
    return this.find(
      {
        isActive: true,
        $or: [
          { ownerId: userId },
          { members: { $elemMatch: { userId, role: { $in: FLEET_OPERATOR_ROLES } } } },
        ],
      },
      { projection: MEMBERSHIP_PROJECTION },
    );
  }

  /** Active fleets the user drives for. */
  async findEmployingDriver(driverId: string): Promise<IFleet[]> {
    if (!this.isValidId(driverId)) return [];
    return this.find(
      {
        isActive: true,
        $or: [
          { drivers: driverId },
          { members: { $elemMatch: { userId: driverId, role: 'driver' } } },
        ],
      },
      { projection: MEMBERSHIP_PROJECTION },
    );
  }

  /** An active fleet by id, or null when it does not exist or is deactivated. */
  async findActiveById(fleetId: string): Promise<IFleet | null> {
    if (!this.isValidId(fleetId)) return null;
    return this.findOne({ _id: fleetId, isActive: true }, { projection: MEMBERSHIP_PROJECTION });
  }
}

export const fleetRepository = new FleetRepository();
