'use strict';

const template = require( './static/ecs-template.json' );

const isNumber = ( v ) => typeof v === 'number' && Number.isFinite( v );
const isString = ( v ) => typeof v === 'string';

const typeChecks = {
	keyword: ( v ) => isString( v ) || ( Array.isArray( v ) && v.every( isString ) ),
	text: isString,
	ip: isString,
	date: ( v ) => isString( v ) && !Number.isNaN( Date.parse( v ) ),
	boolean: ( v ) => typeof v === 'boolean',
	long: Number.isInteger,
	integer: Number.isInteger,
	float: isNumber,
	half_float: isNumber,
	scaled_float: isNumber
};

const fields = {};
const parents = new Set();

function collect( properties, prefix ) {
	for ( const [ name, mapping ] of Object.entries( properties ) ) {
		const path = prefix ? `${ prefix }.${ name }` : name;
		if ( mapping.properties ) {
			parents.add( path );
			collect( mapping.properties, path );
		} else {
			fields[ path ] = mapping;
		}
	}
}
collect( template.mappings.properties, '' );

function isPlainObject( value ) {
	return value !== null && typeof value === 'object' && !Array.isArray( value );
}

function check( value, path, errors ) {
	const mapping = fields[ path ];
	if ( mapping && mapping.type === 'object' ) {
		if ( !isPlainObject( value ) ) {
			errors.push( `${ path }: expected object` );
			return;
		}
		for ( const [ key, item ] of Object.entries( value ) ) {
			if ( !typeChecks.keyword( item ) ) {
				errors.push( `${ path }.${ key }: expected keyword` );
			}
		}
		return;
	}
	if ( mapping ) {
		const typeCheck = typeChecks[ mapping.type ];
		if ( !typeCheck ) {
			errors.push( `${ path }: unsupported type ${ mapping.type }` );
		} else if ( !typeCheck( value ) ) {
			errors.push( `${ path }: expected ${ mapping.type }, got ${ JSON.stringify( value ) }` );
		}
		return;
	}
	if ( parents.has( path ) && isPlainObject( value ) ) {
		for ( const [ key, item ] of Object.entries( value ) ) {
			check( item, `${ path }.${ key }`, errors );
		}
		return;
	}
	errors.push( `${ path }: no such field` );
}

/**
 * Checks a log record against the WMF ECS index template
 *
 * @param {Object} record parsed log record
 * @return {string[]} schema errors, empty if the record conforms
 */
function ecsErrors( record ) {
	const errors = [];
	for ( const required of [ '@timestamp', 'ecs.version' ] ) {
		if ( record[ required ] === undefined ) {
			errors.push( `${ required }: required` );
		}
	}
	for ( const [ key, value ] of Object.entries( record ) ) {
		check( value, key, errors );
	}
	return errors;
}

module.exports = { ecsErrors };
