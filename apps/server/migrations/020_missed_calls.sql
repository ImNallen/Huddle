CREATE INDEX direct_call_missed_replay ON direct_call(callee_id, revision)
  WHERE reason = 'timeout';
CREATE INDEX direct_call_missed_history ON direct_call(callee_id, conversation_id, revision DESC)
  WHERE reason = 'timeout';
