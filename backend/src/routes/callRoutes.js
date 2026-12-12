const express = require('express');
const {
  getCalls,
  getIceServers,
  getActiveCall,
  getPresence,
  getCallById,
  initiateCall,
  startCall,
  acceptCall,
  rejectCall,
  endCall,
  registerDeviceToken,
} = require('../controllers/callController');
const { protect } = require('../middleware/auth');
const {
  idParamRule,
  startCallRules,
  initiateCallRules,
  callIdParamRules,
  rejectCallRules,
  endCallRules,
} = require('../validators');

const router = express.Router();

router.use(protect);

router.get('/', getCalls);
router.get('/ice-servers', getIceServers);
router.get('/active', getActiveCall);
router.get('/presence/:userId', idParamRule('userId'), getPresence);
router.post('/device-token', registerDeviceToken);
router.get('/:id', callIdParamRules, getCallById);

router.post('/', startCallRules, startCall);
router.post('/initiate', initiateCallRules, initiateCall);

router.patch('/:id/accept', callIdParamRules, acceptCall);
router.patch('/:id/reject', rejectCallRules, rejectCall);
router.patch('/:id/end', endCallRules, endCall);

module.exports = router;
