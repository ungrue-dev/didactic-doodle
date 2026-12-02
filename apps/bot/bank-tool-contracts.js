import {batchTool} from './batch-payments.js';
import {proposalTools} from './workspace-proposals.js';
import {workspaceReadTools} from './workspace-read-tools.js';

export const id = {type:'string', pattern:'^[a-zA-Z0-9_-]{1,80}$'};
const accountId={type:'string',enum:['main','reserve','usd','archive']};
export const proposal = {accountId,payeeId:id,amountMinor:{type:'integer',minimum:1,maximum:1000000000},currency:{type:'string',enum:['BYN','USD']}};
const transactionDate={type:'string',pattern:'^\\d{4}-\\d{2}-\\d{2}$',description:'Календарная дата YYYY-MM-DD по времени Минска, включительно.'};
export const specs = {transactionReference:{accountId,transactionId:id,mode:{type:'string',enum:['inspect','repeat']}},collect:{mode:{type:"string",enum:["start","update","clear","resume"]}},accounts:{},transactions:{accountId,payeeId:id,payeeName:{type:'string',maxLength:100,description:'Название или его фрагмент из запроса пользователя, включая неизвестного контрагента.'},from:transactionDate,to:transactionDate,direction:{type:'string',enum:['incoming','outgoing']},order:{type:'string',enum:['newest','oldest']}},payees:{offerSelection:{type:"boolean"}},status:{draftId:id},propose:proposal,promises:{},incomeForecast:{},registerPromise:{accountId:{type:'string',enum:['main','reserve','usd'],description:'Счёт зачисления только при явном указании пользователя. Иначе опусти поле.'},payer:{type:"string",maxLength:80},amountMinor:proposal.amountMinor,currency:proposal.currency,date:{type:"string",maxLength:80}}};
const descriptions={promises:'Прочитать план-поступления, плательщиков, сроки и статусы из банка.',incomeForecast:'Прогноз поступлений на календарные неделю и месяц. Банк считает фактические и план-поступления по каждому открытому счёту. Каждое план-поступление включено в прогноз своего счёта.',registerPromise:'Только по сообщению о конкретном план-поступлении: подготовить карточку для проверки человеком. Запись план-поступления этим инструментом невозможна. Если не хватает имени, даты или суммы с валютой, спроси. Передай дату так, как её написал пользователь; сумму — в сотых долях.',transactionReference:'Проверить исходящую операцию по ID из истории и доступные средства. inspect сохраняет ссылку, repeat перепроверяет условия для явно запрошенного повторения.',collect:'Проверить поля текущего поручения по словам пользователя. start начинает новое поручение, update дополняет активное. Не создаёт черновик.',accounts:'Прочитать счета, валюты и остатки.',transactions:'Найти операции в банковской выписке. Передай имя контрагента из вопроса дословно в payeeName, даже если его нет в справочнике. Учитывай указанный период (from/to включительно), счёт и направление. Для самых ранних операций укажи order=oldest.',payees:'Прочитать справочник доступных получателей.',status:'Проверить фактическое состояние указанного черновика.',propose:'Только по просьбе подготовить новый перевод. Указать проверяемые условия и сумму в сотых долях валюты. Создаёт черновик для проверки человеком.'};
export const tools = Object.entries(specs).map(([name,properties])=>({type:'function',function:{name,description:descriptions[name],parameters:{type:'object',properties,required:['transactions','payees'].includes(name)?[]:Object.keys(properties).filter(k=>name!=='registerPromise'||k!=='accountId'),additionalProperties:false}}}));
tools.push(batchTool(proposal),...workspaceReadTools,...proposalTools);

// Restrict a call to the fields actually collected for this action.
export function withVerifiedToolFields(tool, fields) {
  const base = tool.function.parameters;
  const properties = Object.fromEntries(Object.entries(fields).map(([key,value]) => {
    if (!Object.hasOwn(base.properties,key) || value === undefined) throw new Error('Invalid bound tool field');
    return [key,{...base.properties[key],enum:[value]}];
  }));
  return {...tool,function:{...tool.function,parameters:{...base,properties,required:Object.keys(properties)}}};
}
