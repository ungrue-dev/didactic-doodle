export const kinds={
  prepareBalanceFloor:['balanceFloor'],preparePromiseReview:['reviewPromise'],
  reviewDestination:['document','receipt','draft','incoming','cashflow']
};
const supported=new Set(Object.values(kinds).flat());
export const availableReviewKind=kind=>supported.has(kind);
