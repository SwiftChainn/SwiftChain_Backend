import { Router } from 'express';
import authenticate from '../middleware/authenticate';
import validate from '../middleware/validate';
import {
  issueSocketSubscriptionToken,
  revokeSocketSubscriptionToken,
  rotateSocketSubscriptionToken,
} from '../controllers/socketSubscriptionTokenController';
import {
  issueSocketSubscriptionTokenSchema,
  revokeSocketSubscriptionTokenSchema,
  rotateSocketSubscriptionTokenSchema,
} from '../validators/socketSubscriptionTokenValidator';

const router = Router();

router.use(authenticate);
router.post('/', validate({ body: issueSocketSubscriptionTokenSchema }), issueSocketSubscriptionToken);
router.post(
  '/revoke',
  validate({ body: revokeSocketSubscriptionTokenSchema }),
  revokeSocketSubscriptionToken,
);
router.post(
  '/rotate',
  validate({ body: rotateSocketSubscriptionTokenSchema }),
  rotateSocketSubscriptionToken,
);

export default router;
