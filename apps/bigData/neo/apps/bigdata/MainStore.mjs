import Model    from './MainModel.mjs';
import Pipeline from '../../node_modules/neo.mjs/src/data/Pipeline.mjs';
import Store    from '../../node_modules/neo.mjs/src/data/Store.mjs';

/**
 * @summary Store for the Big Data benchmark grid that loads generated rows from the Data Worker through a Pipeline.
 * @class BigData.MainStore
 * @extends Neo.data.Store
 */
class MainStore extends Store {
    static config = {
        /**
         * @member {String} className='BigData.MainStore'
         * @protected
         */
        className: 'BigData.MainStore',
        /**
         * @member {Number} amountColumns_=50
         * @reactive
         */
        amountColumns_: 50,
        /**
         * @member {Number} amountRows_=1000
         * @reactive
         */
        amountRows_: 1000,
        /**
         * @member {Boolean} autoInitRecords=false
         */
        autoInitRecords: false,
        /**
         * @member {Object[]} filters
         * @reactive
         */
        filters: [{
            property: 'firstname',
            operator: 'like',
            value   : null
        }, {
            property: 'lastname',
            operator: 'like',
            value   : null
        }],
        /**
         * @member {Neo.data.Model} model=Model
         * @reactive
         */
        model: Model
    }

    /**
     * Monotonic identifier incremented on every generation request so superseded Data Worker replies are discarded.
     * @member {Number} activeLoadId=0
     * @protected
     */
    activeLoadId = 0
    /**
     * Reusable Data Worker pipeline owned by this store.
     * @member {Neo.data.Pipeline|null} dataPipeline=null
     * @protected
     */
    dataPipeline = null

    /**
     * @summary Reloads rows through the Data Worker whenever `amountColumns` changes at runtime.
     * @param {Number} value
     * @param {Number} oldValue
     * @protected
     */
    afterSetAmountColumns(value, oldValue) {
        if (oldValue !== undefined && !this.preventDataGeneration) {
            this.loadGeneratedData(this.amountRows, value)
        }
    }

    /**
     * @summary Reloads rows through the Data Worker whenever `amountRows` changes at runtime.
     * @param {Number} value
     * @param {Number} oldValue
     * @protected
     */
    afterSetAmountRows(value, oldValue) {
        if (oldValue !== undefined && !this.preventDataGeneration) {
            this.loadGeneratedData(value, this.amountColumns)
        }
    }

    /**
     * @summary Prevents the unfiltered projection from triggering a second generation or Data Worker pipeline.
     * @param {Object} config
     * @returns {Neo.collection.Base}
     * @protected
     */
    createAllItems(config) {
        config.pipeline              = null;
        config.preventDataGeneration = true;
        return super.createAllItems(config)
    }

    /**
     * @summary Destroys the owned Data Worker pipeline alongside the store.
     * @param {...*} args
     */
    destroy(...args) {
        let me = this;

        me.dataPipeline?.destroy();
        me.dataPipeline = null;
        super.destroy(...args)
    }

    /**
     * @summary Returns the reusable Data Worker pipeline that generates rows off the App Worker thread.
     * @returns {Neo.data.Pipeline}
     * @protected
     */
    ensureDataPipeline() {
        let me = this;

        me.dataPipeline ??= Neo.create(Pipeline, {
            connection: {
                className : 'BigData.data.GeneratorConnection',
                modulePath: 'apps/bigdata/data/GeneratorConnection.mjs'
            },
            maxRemoteRetries: 0,
            store           : me,
            workerExecution : 'data'
        });

        if (me.pipeline !== me.dataPipeline) {
            me.pipeline = me.dataPipeline
        }

        return me.dataPipeline
    }

    /**
     * @summary Requests generated rows from the Data Worker pipeline and commits them unless superseded.
     * @param {Number} amountRows
     * @param {Number} amountColumns
     * @returns {Promise<Object[]|null>}
     * @protected
     */
    async loadGeneratedData(amountRows, amountColumns) {
        let me       = this,
            loadId   = ++me.activeLoadId,
            start    = performance.now(),
            pipeline = me.ensureDataPipeline();

        if (pipeline.workerExecution === 'data' && !pipeline.remoteId) {
            await pipeline.initRemoteExecution()
        }

        if (me.isDestroyed || me.activeLoadId !== loadId) {
            return null
        }

        if (pipeline.remoteInitializationError) {
            throw pipeline.remoteInitializationError
        }

        let data = await pipeline.read({amountColumns, amountRows});

        if (me.isDestroyed || me.activeLoadId !== loadId || !Array.isArray(data)) {
            return null
        }

        if (me.model.amountColumns !== amountColumns) {
            me.model.amountColumns = amountColumns;
            me.fire('columnsChange', {amountColumns, amountRows})
        }

        console.log('Start generating data and adding to collection');

        if (me.holdsRecords()) {
            me.clearSilent()
        }

        // Turbo Mode: Passing false as the 2nd argument disables the eager Record creation.
        // This enables the Store to use the lazy-load chunking mechanism for massive performance gains.
        me.add(data, false);

        console.log(`Data generation and collection add total time: ${Math.round(performance.now() - start)}ms`);

        return data
    }

    /**
     * @summary Starts the initial Data Worker row load once all store configs have been applied.
     */
    onConstructed() {
        super.onConstructed();

        if (!this.preventDataGeneration) {
            this.loadGeneratedData(this.amountRows, this.amountColumns)
        }
    }
}

export default Neo.setupClass(MainStore);
