import { Router } from 'express';
import { getPublicEscrowProof } from '../controllers/escrowController';
import { publicProofLimiter } from '../middlewares/rateLimiter';

/**
 * Unauthenticated routes. Mounted at /api/v1/public by the root router.
 *
 * Endpoints:
 *   GET /api/v1/public/escrow-proofs/:token — signed escrow proof for a proof token (#362)
 */
const router = Router();

/**
 * @openapi
 * /v1/public/escrow-proofs/{token}:
 *   get:
 *     tags: [Escrow]
 *     summary: Verify an escrow with a public proof token (no auth)
 *     description: |
 *       Returns the signed escrow verification payload captured when the
 *       token was issued from `POST /v1/escrow/{escrowId}/proof-tokens`.
 *       Nothing beyond the signed payload is returned. Rate limited per IP.
 *     parameters:
 *       - in: path
 *         name: token
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: Signed escrow verification DTO
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 data:
 *                   $ref: '#/components/schemas/EscrowVerificationResponse'
 *       404:
 *         description: Malformed, tampered or unknown token
 *       410:
 *         description: Token expired or revoked
 *       429:
 *         description: Rate limit exceeded
 */
router.get('/escrow-proofs/:token', publicProofLimiter, getPublicEscrowProof);

export default router;
