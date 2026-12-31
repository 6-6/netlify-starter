const { MongoClient, ObjectId } = require('mongodb');
const { createHash } = require('crypto');
const assert = require('assert');
const e = process.env;
let stage = 'context';

async function check() {
  assert(e.CONTEXT === 'deploy-preview' && e.REVIEW_ID === '1');
  assert(e.HEAD === 'verify/waline-preview-8fd97b9');
  stage = 'identity';
  assert(createHash('sha256').update(e.MONGO_USER).digest('hex') ===
    '3ee15a107ce3903fb9a951635e25b5fc7ca5adc7660d8a9197d9e5f66e162d6a');
  assert(e.MONGO_DB === 'waline');
  stage = 'parse';
  const list = x => (x.startsWith('[') ? JSON.parse(x) : [x]).flatMap(item => String(item).split(','));
  const ports = list(e.MONGO_PORT || '27017');
  const hosts = list(e.MONGO_HOST).map((h,i) => {
    assert(/^[a-z0-9.-]+\.mongodb\.net$/i.test(h));
    return h + ':' + Number(ports[i] || ports[0]);
  });
  stage = 'client';
  const auth = encodeURIComponent(e.MONGO_USER) + ':' + encodeURIComponent(e.MONGO_PASSWORD);
  const client = new MongoClient('mongodb://' + auth + '@' + hosts.join(',') + '/waline', {
    authSource: e.MONGO_AUTHSOURCE || 'admin', ssl: true,
    useNewUrlParser: true, useUnifiedTopology: true, serverSelectionTimeoutMS: 12000,
    ...(e.MONGO_REPLICASET ? { replicaSet: e.MONGO_REPLICASET } : {})
  });
  try {
    stage = 'connect';
    await client.connect();
    const db = client.db('waline');
    stage = 'roles';
    const {authInfo} = await db.command({connectionStatus:1,showPrivileges:true});
    assert.deepStrictEqual(authInfo.authenticatedUsers.map(x=>x.user), [e.MONGO_USER]);
    const names = ['Comment','Users'];
    for (const action of ['find','insert','update','remove']) {
      const allowed = authInfo.authenticatedUserPrivileges.filter(p=>p.actions.includes(action));
      assert.deepStrictEqual(allowed.map(p=>p.resource.db+'.'+p.resource.collection).sort(),
        names.map(n=>'waline.'+n));
    }
    console.log('CHECK scoped identity PASS');
    const session = client.startSession();
    const probes = names.map(n=>[db.collection(n),{_id:new ObjectId()}]);
    try {
      session.startTransaction({readConcern:{level:'snapshot'}});
      for (const [c,id] of probes) {
        stage = c.collectionName + ' insert';
        await c.insertOne({...id,probe:1},{session});
        stage = c.collectionName + ' update';
        assert.strictEqual((await c.updateOne({...id,probe:1},{$set:{probe:2}},{session})).modifiedCount,1);
        assert(await c.findOne({...id,probe:2},{session}));
        stage = c.collectionName + ' delete';
        assert.strictEqual((await c.deleteOne({...id,probe:2},{session})).deletedCount,1);
        assert.strictEqual(await c.findOne(id,{session}),null);
        console.log('CHECK '+c.collectionName+' CRUD PASS');
      }
    } finally {
      try { if (session.inTransaction()) await session.abortTransaction(); }
      finally { await session.endSession(); }
    }
    stage = 'cleanup';
    for (const [c,id] of probes) assert.strictEqual(await c.findOne(id),null);
    console.log('CHECK rollback and independent cleanup PASS');
  } finally { await client.close(); }
}
check().catch(err=>{
  console.error('CHECK failed at',stage,Number(err.code)||0,err.name.replace(/[^a-zA-Z]/g,''),['auth','SSL','tls','option','port','timeout','network','transaction','session','not supported','replica','undefined','topology','argument','not a function','certificate','authorized','Invalid'].filter(k=>err.message.toLowerCase().includes(k.toLowerCase())).join(','));
  process.exitCode=1;
});
