import Base from '../../../node_modules/neo.mjs/src/data/connection/Base.mjs';

/**
 * @summary Data Worker connection that generates Big Data benchmark rows off the App Worker thread.
 * @class BigData.data.GeneratorConnection
 * @extends Neo.data.connection.Base
 */
class GeneratorConnection extends Base {
    static config = {
        /**
         * @member {String} className='BigData.data.GeneratorConnection'
         * @protected
         */
        className: 'BigData.data.GeneratorConnection'
    }

    /**
     * @member {String[]} firstnames
     * @protected
     */
    firstnames = [
        'Amanda', 'Andrew', 'Anthony', 'Ashley', 'Barbara', 'Betty', 'Brian', 'Carol', 'Charles', 'Christopher',
        'Daniel', 'David', 'Deborah', 'Donna', 'Elizabeth', 'Emily', 'George', 'Jack', 'James', 'Jennifer',
        'Jessica', 'Joe', 'John', 'Joseph', 'Joshua', 'Karen', 'Kenneth', 'Kelly', 'Kevin', 'Kimberly',
        'Linda', 'Lisa', 'Margaret', 'Mark', 'Mary', 'Matthew', 'Max', 'Melissa', 'Michael', 'Michelle',
        'Nancy', 'Patricia', 'Paul', 'Richard', 'Robert', 'Ronald', 'Sam', 'Sandra', 'Sarah', 'Stephanie',
        'Steven', 'Susan', 'Thomas', 'Timothy', 'Tobias', 'William'
    ]
    /**
     * @member {String[]} lastnames
     * @protected
     */
    lastnames = [
        'Adams', 'Allen', 'Anderson', 'Baker', 'Brown', 'Campbell', 'Carter', 'Clark', 'Davis', 'Flores',
        'Garcia', 'Gonzales', 'Green', 'Hall', 'Harris', 'Hernandez', 'Hill', 'Jackson', 'Johnson', 'Jones',
        'King', 'Lee', 'Lewis', 'Lopez', 'Martin', 'Martinez', 'Miller', 'Mitchell', 'Moore', 'Nelson',
        'Nguyen', 'Perez', 'Rahder', 'Ramirez', 'Roberts', 'Rivera', 'Robinson', 'Rodriguez', 'Sanchez', 'Scott',
        'Smith', 'Taylor', 'Thomas', 'Thompson', 'Torres', 'Uhlig', 'Walker', 'Waters', 'White', 'Williams',
        'Wilson', 'Wright', 'Young'
    ]

    /**
     * @summary Generates `amountRows` plain row objects with `amountColumns` fields inside the Data Worker.
     * @param {Number} amountRows
     * @param {Number} amountColumns
     * @returns {Object[]}
     */
    generateData(amountRows, amountColumns) {
        console.log('Start creating data', {amountRows, amountColumns});

        let me               = this,
            start            = performance.now(),
            amountFirstnames = me.firstnames.length,
            amountLastnames  = me.lastnames.length,
            records          = [],
            row              = 0,
            column, record;

        for (; row < amountRows; row++) {
            column = 7;
            record = {
                id       : row + 1,
                counter  : Math.round(Math.random() * 100),
                firstname: me.firstnames[Math.floor(Math.random() * amountFirstnames)],
                lastname : me.lastnames[ Math.floor(Math.random() * amountLastnames)],
                progress : Math.round(Math.random() * 100)
            };

            for (; column <= amountColumns; column++) {
                record['number' + column] = Math.round(Math.random() * 10000)
            }

            records.push(record)
        }

        console.log(`Data creation total time: ${Math.round(performance.now() - start)}ms`);

        return records
    }

    /**
     * @summary Pipeline read entrypoint invoked inside the Data Worker.
     * @param {Object} [params={}]
     * @param {Number} [params.amountColumns=50]
     * @param {Number} [params.amountRows=1000]
     * @returns {Promise<Object[]>}
     */
    async read({amountColumns=50, amountRows=1000}={}) {
        return this.generateData(amountRows, amountColumns)
    }
}

export default Neo.setupClass(GeneratorConnection);
