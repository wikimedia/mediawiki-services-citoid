'use strict';

const winston = require( 'winston' );
const { ecsFields, ecsStringify } = require( '@elastic/ecs-winston-format' );

const ECS_VERSION = '1.11.0';

const LEVEL = Symbol.for( 'level' );
const SPLAT = Symbol.for( 'splat' );

const levels = {
	fatal: 0,
	error: 0,
	warn: 1,
	info: 2,
	http: 3,
	verbose: 4,
	debug: 5,
	trace: 5,
	silly: 6
};

const ECS_ERROR_KEYS = new Set( [ 'code', 'id', 'message', 'stack_trace', 'type' ] );

function isPlainObject( value ) {
	return value !== null && typeof value === 'object' &&
		Object.getPrototypeOf( value ) === Object.prototype;
}

function isEcsError( value ) {
	return isPlainObject( value ) && Object.entries( value ).every(
		( [ key, item ] ) => ECS_ERROR_KEYS.has( key ) && typeof item === 'string'
	);
}

function stringifyDetail( detail ) {
	if ( typeof detail === 'string' ) {
		return detail;
	}
	try {
		const json = JSON.stringify( detail );
		return json === undefined ? String( detail ) : json;
	} catch {
		return String( detail );
	}
}

/**
 * Serializes an error into an ECS error object.
 *
 * @param {*} err error to serialize
 * @return {!Object} the ECS error object
 */
function errForLog( err ) {

	if ( isEcsError( err ) ) {
		return err;
	}

	if ( !err || typeof err !== 'object' ) {
		return { message: String( err ) };
	}

	const ret = {
		type: err.name || ( err.constructor && err.constructor.name ) || 'Object'
	};

	const detail = err.detail || err.message;
	if ( detail ) {
		ret.message = stringifyDetail( detail );
	} else if ( !( err instanceof Error ) ) {
		ret.message = stringifyDetail( err );
	}

	const code = err.code || err.type;
	if ( code ) {
		ret.code = String( code );
	}

	// remove the stack trace only for 500 errors and if enabled
	if ( Number.parseInt( err.status, 10 ) === 500 && err.stack ) {
		ret.stack_trace = err.stack;
	}

	return ret;

}

// log( 'warn', 'Request failed', err ) makes Winston write the message
// 'Request failed boom' (err.message is 'boom'). Change it back to
// 'Request failed'. Winston does not add the text if the message has a
// token such as %s or %d, so keep the message as it is then.
const FORMAT_TOKEN = /%[scdjifoO%]/;

function messageWithoutError( message, thrown ) {
	if ( thrown === null || typeof thrown !== 'object' || !thrown.message ||
		typeof message !== 'string' ) {
		return message;
	}
	const suffix = ` ${ thrown.message }`;
	if ( !message.endsWith( suffix ) ) {
		return message;
	}
	const original = message.slice( 0, -suffix.length );
	return FORMAT_TOKEN.test( original ) ? message : original;
}

function withSerializedError( record ) {
	if ( record.error === undefined || record.error === null ) {
		if ( 'error' in record ) {
			const copy = Object.assign( {}, record );
			delete copy.error;
			return copy;
		}
		return record;
	}
	if ( isEcsError( record.error ) ) {
		return record;
	}
	return Object.assign( {}, record, { error: errForLog( record.error ) } );
}

/**
 * Makes the record for log( level, message, error, fields ), with the
 * error in ECS form.
 *
 * @param {!Object} info Winston record
 * @return {!Object} the record with error.* in ECS form
 */
function withEcsError( info ) {
	if ( info instanceof Error ) {
		const level = info.level;
		const levelSymbol = info[ LEVEL ];
		delete info.level;
		delete info[ LEVEL ];
		const error = errForLog( info );
		return { [ LEVEL ]: levelSymbol, level, message: error.message || '', error };
	}

	const splat = info[ SPLAT ];
	if ( !Array.isArray( splat ) || splat.length === 0 ) {
		return withSerializedError( info );
	}

	const thrown = splat[ 0 ];
	const fields = isPlainObject( splat[ 1 ] ) ? splat[ 1 ] : {};
	const record = Object.assign( {}, fields, {
		[ LEVEL ]: info[ LEVEL ],
		level: info.level,
		message: messageWithoutError( info.message, thrown )
	} );
	if ( thrown !== undefined && thrown !== null ) {
		record.error = thrown;
	}
	return withSerializedError( record );
}

const ecsError = winston.format( withEcsError );

const serviceName = winston.format(
	( info, name ) => mergeDefaults( info, { service: { name } } )
);

const wmfEcsVersion = winston.format( ( info ) => {
	info[ 'ecs.version' ] = ECS_VERSION;
	return info;
} );

/**
 * Creates a Winston logger that writes ECS-formatted JSON to stdout
 *
 * @param {string} name service name
 * @param {Object} [conf] logging config
 * @param {string} [conf.level] minimum level to log
 * @param {string} [conf.format] 'ecs' or the name of a winston format
 * @param {boolean} [conf.silent] suppress all output
 * @return {winston.Logger}
 */
function createLogger( name, conf = {} ) {
	const format = ( conf.format || 'ecs' ) === 'ecs' ?
		winston.format.combine(
			ecsError(),
			ecsFields( { convertReqRes: false } ),
			serviceName( name ),
			wmfEcsVersion(),
			ecsStringify()
		) :
		winston.format.combine(
			ecsError(),
			serviceName( name ),
			winston.format[ conf.format ]()
		);
	return winston.createLogger( {
		levels,
		level: conf.level || 'info',
		silent: !!conf.silent,
		format,
		transports: [ new winston.transports.Console() ]
	} );
}

function mergeDefaults( info, defaults ) {
	const merged = Object.assign( {}, info );
	for ( const [ key, value ] of Object.entries( defaults ) ) {
		if ( merged[ key ] === undefined ) {
			merged[ key ] = value;
		} else if ( isPlainObject( merged[ key ] ) && isPlainObject( value ) ) {
			merged[ key ] = mergeDefaults( merged[ key ], value );
		}
	}
	return merged;
}

/**
 * Creates a child logger that deep-merges bindings into each record.
 * Winston's own child() merges shallowly, so a log call with http.response
 * would remove the bound http.request. Records below the logger level are
 * dropped here, because Winston formats every record before it filters by level.
 *
 * @param {winston.Logger} logger parent logger
 * @param {Object} bindings ECS fields to add to each record
 * @return {winston.Logger}
 */
function childLogger( logger, bindings ) {
	return Object.create( logger, {
		write: {
			value: ( info ) => {
				if ( !logger.isLevelEnabled( info.level ) ) {
					return;
				}
				logger.write( mergeDefaults( withEcsError( info ), bindings ) );
			}
		}
	} );
}

module.exports = {
	createLogger,
	childLogger,
	errForLog
};
