// The daemon arrives with #1147. Exit non-zero so an operator does not mistake this for a verifier.
console.error('signet-verifier: the verification loop is not implemented yet');
process.exitCode = 1;
