/** Request-local outcomes. An interrupted call retains its unconfirmed outcome. */
export function agentActions() {
  /** @type {import('./public/action-log.js').ActionEvent[]} */
  const events = [];
  /** @param {import('./public/action-log.js').ActionEvent} unconfirmed */
  function begin(unconfirmed) {
    const index = events.push(unconfirmed) - 1;
    /** @param {import('./public/action-log.js').ActionEvent} outcome */
    return outcome => { events[index] = outcome };
  }
  return {events, begin};
}

const validRows = {
  accounts: row => typeof row?.id === 'string' && Number.isSafeInteger(row.balanceMinor),
  payees: row => typeof row?.id === 'string' && typeof row.name === 'string',
  transactions: row => typeof row?.id === 'string' && Number.isSafeInteger(row.amountMinor)
};

export async function readTool(actions, name, args, bank) {
  const finish = actions.begin(name + '_unknown');
  let path = name === 'status' ? 'drafts/' + args.draftId : name;
  if (name === 'transactions') {
    const query = new URLSearchParams();
    for (const key of ['accountId','payeeId','direction']) {
      if (args[key]) query.set(key, args[key]);
    }
    if (query.size) path += '?' + query;
  }
  const result = await bank(path);
  if (name === 'transactions' && args.order === 'oldest' && Array.isArray(result?.transactions)) {
    result.transactions.sort((a,b) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id));
  }
  if (name === 'status') {
    if (result?.id === args.draftId && ['pending','confirmed','cancelled'].includes(result.status)) finish('status_read');
  } else {
    const rows = result?.[name];
    if (Array.isArray(rows) && rows.every(validRows[name])) finish(name + (rows.length ? '_read' : '_empty'));
  }
  return result;
}
