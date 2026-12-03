"use strict";

module.exports = function createLifecycleBoardValidate({
  BoardValidationError,
  fail,
  state,
  validateBoardState,
}) {
  function runBoardValidate(options = {}) {
    runBoardOperation(validateBoardState, options, state, fail, BoardValidationError);
  }

  return {
    runBoardValidate,
  };
};

function runBoardOperation(operation, options, state, fail, BoardValidationError) {
  try {
    operation({
      ...options,
      ticketScopedValidation:
        options.ticketScopedValidation ??
        Boolean(state.activeGovernanceMutationContext?.metadata?.ticket),
      currentTicketId: options.currentTicketId || state.activeGovernanceMutationContext?.metadata?.ticket || null,
    });
  } catch (error) {
    if (error instanceof BoardValidationError) {
      fail(error.message);
    }
    throw error;
  }
}

module.exports.runBoardOperation = runBoardOperation;
