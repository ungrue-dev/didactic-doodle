// Retry only a read. A Retry-After belongs to the caller, which can wait for
// the server's advertised time instead of issuing an immediate second request.
export async function retryBankRead(read,{signal,retryRequestTimeout=false}={}){
  try{return await read()}
  catch(error){
    const transient=error.bankStatus===undefined
      ? error instanceof TypeError || error.name==='TimeoutError'
      : [500,502,503,504].includes(error.bankStatus) || (retryRequestTimeout && error.bankStatus===408);
    if(!transient || signal?.aborted || error.retryAfter)throw error;
    return read();
  }
}
