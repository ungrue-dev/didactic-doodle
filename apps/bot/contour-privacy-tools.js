import {tools as bankTools} from './bank-tool-contracts.js';
import {validStatementPeriod} from './public/transaction-search.js';

const catalog = new Map(bankTools.map(tool => [tool.function.name, tool]));
const referenceFields = new Set(['id','accountId','payeeId','draftId','transactionId']);
const dynamicEnums = new Set(['id','draftId','accountId','payeeId','transactionId','amountMinor','payer','date','payeeName','from','to']);
const accountRoles = {main:'основной',reserve:'резервный',usd:'валютный',archive:'архивный'};

function invalid() {
  throw new Error('Invalid private model tool schema');
}

// Descriptions, patterns and property names come from the program. Only the bank's
// constrained field set and checked enum values may vary from one call to the next.
function projectSchema(base, incoming, privacy, field) {
  if (!incoming || typeof incoming !== 'object') invalid();
  const schema = {...base};
  if (base.properties) {
    if (!incoming.properties || typeof incoming.properties !== 'object' || Array.isArray(incoming.properties)) invalid();
    schema.properties = Object.fromEntries(Object.keys(incoming.properties).map(name => {
      if (!Object.hasOwn(base.properties,name)) invalid();
      return [name, projectSchema(base.properties[name],incoming.properties[name],privacy,name)];
    }));
    const required = incoming.required ?? base.required;
    if (!Array.isArray(required) || required.some(name => !Object.hasOwn(schema.properties,name))) invalid();
    schema.required = required;
  }
  if (base.items) schema.items = projectSchema(base.items,incoming.items,privacy,field);
  if (referenceFields.has(field)) {
    // The bank validates the original ID after decoding. An opaque reference has
    // a different alphabet and length from a UUID or a bank record number.
    delete schema.pattern;
    delete schema.maxLength;
  }
  const values = incoming.enum ?? base.enum;
  if (values !== undefined) {
    if (!Array.isArray(values) || !values.length || values.length > 64) invalid();
    schema.enum = values.map(value => {
      if (base.enum && !base.enum.includes(value)) invalid();
      if (!base.enum) {
        if (!dynamicEnums.has(field) || values.length !== 1) invalid();
        if (field === 'amountMinor') {
          if (!Number.isSafeInteger(value) || value < base.minimum || value > base.maximum) invalid();
        } else if (typeof value !== 'string' || !value || value.length > (base.maxLength ?? 160)) invalid();
        if ((field === 'from' || field === 'to') && !validStatementPeriod({from:value})) invalid();
      }
      return referenceFields.has(field) || dynamicEnums.has(field) ? privacy.encodeField(field,value) : value;
    });
  }
  if (field === 'accountId') {
    const known = (values ?? Object.keys(accountRoles)).filter(id => Object.hasOwn(accountRoles,id));
    const roles = known.map(id => accountRoles[id]+' — '+privacy.encodeField(field,id));
    if (roles.length) schema.description = [schema.description,'Обозначения типов счетов: '+roles.join(', ')+'. Используй точную ссылку для указанного типа.'].filter(Boolean).join(' ');
  }
  return schema;
}

export function encodeContourTools(tools, choice, privacy) {
  const result = {};
  if (tools !== undefined) {
    if (!Array.isArray(tools)) invalid();
    result.tools = tools.map(tool => {
      const base = catalog.get(tool?.function?.name);
      if (!base || tool.type !== 'function') invalid();
      const parameters = projectSchema(base.function.parameters,tool.function.parameters,privacy);
      let description = base.function.description;
      if (base.function.name === 'transactions' && Object.values(parameters.properties).every(field=>field.enum?.length===1)) {
        description = parameters.required.length
          ? 'Прочитать выписку по указанным условиям поиска. Заполни все поля их точными значениями из enum.'
          : 'Прочитать выписку по уже проверенным условиям поиска. Передай пустой объект {}.';
      }
      return {type:'function',function:{...base.function,description,parameters}};
    });
  }
  if (choice === 'none' || choice === 'auto' || choice === 'required') result.tool_choice = choice;
  else if (choice !== undefined) {
    const name = choice?.function?.name;
    if (choice?.type !== 'function' || !catalog.has(name) || !result.tools?.some(tool => tool.function.name === name)) invalid();
    result.tool_choice = {type:'function',function:{name}};
  }
  return result;
}
