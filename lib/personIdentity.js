'use strict';

function isUnidentifiedPerson(person) {
  return (
    !person.identityHandle &&
    !(person.sourceHandles || []).length &&
    (person.nameSource === 'default' ||
      (!person.nameSource && /^Person \d+$/.test(person.name || '')))
  );
}

module.exports = { isUnidentifiedPerson };
