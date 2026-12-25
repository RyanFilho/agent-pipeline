// Says which problems of a page the default branch has too.

/**
 * Gives a test for the problems of `result`. `onBase` is the result of the same page, browser and size
 * on the merge base, and `isListed` says whether the config there lists the page.
 */
export const knownOnBase = (result, onBase, isListed) => {
  const status = onBase?.status;
  // A page that is not there, or is an error page: what the layout around it has says nothing.
  const isMissing = [404, 410].includes(status) && !isListed;
  if (!onBase || isMissing || (status >= 400 && status !== result.status)) return () => false;
  return ({ check, rule, message }) => onBase.problems.some((other) => other.check === check && other.rule === rule && other.message === message);
};
