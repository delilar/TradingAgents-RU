"""Read-only native adaptive campaign comparison. No dispatch or archive modifications."""
import argparse, collections, hashlib, json, pathlib, sqlite3

DYNAMIC_KEYS={"bot_name","tab_name","robot","execution_id","order_number_user_native","order_number_market_native","trade_number_native","trade_parent_order_native","trade_position_native"}
# Native separate process identities can differ; position_ref/order_ref preserved as
# exported ordinal associations, along with time, quantity, side, price and state.
def economic(value):
    if isinstance(value,list): return [economic(v) for v in value]
    if isinstance(value,dict): return {k:economic(v) for k,v in value.items() if k not in DYNAMIC_KEYS}
    return value

def dataset_view(value):
    # Only the absolute location of the same hash-pinned file is run-local.
    result=dict(value)
    if isinstance(result.get("pin"),dict):
        result["pin"]={k:v for k,v in result["pin"].items() if k!="path"}
    return result

def execution_links(value):
    orders={x["order_ref"]:x for x in value["orders"]}
    if len(orders)!=len(value["orders"]):raise ValueError("Duplicate native order ref")
    out=[]
    for row in value["rows"]:
        order=orders.get(row["order_ref"])
        if not order:raise ValueError("Native fill without referenced order")
        out.append({"order_ref":row["order_ref"],"position_ref_matches":row["position_ref"]==order["position_ref"],"user_order_matches":row["order_number_user_native"]==order["order_number_user_native"],"market_order_matches":row["order_number_market_native"]==order["order_number_market_native"],"trade_parent_matches_market":row["trade_parent_order_native"]==order["order_number_market_native"]})
    return out

def fingerprint(value):
    return hashlib.sha256(json.dumps(value,sort_keys=True,ensure_ascii=False,separators=(",",":")).encode()).hexdigest()

def diff_paths(a,b,path="$",limit=12):
    if a==b:return []
    if type(a)!=type(b):return [{"path":path,"original":a,"repeat":b}]
    if isinstance(a,dict):
        out=[]
        for k in sorted(set(a)|set(b)):
            if k not in a or k not in b:out.append({"path":f"{path}.{k}","original_present":k in a,"repeat_present":k in b})
            else:out+=diff_paths(a[k],b[k],f"{path}.{k}",limit-len(out))
            if len(out)>=limit:break
        return out[:limit]
    if isinstance(a,list):
        out=[] if len(a)==len(b) else [{"path":path+".length","original":len(a),"repeat":len(b)}]
        for i,(x,y) in enumerate(zip(a,b)):
            out+=diff_paths(x,y,f"{path}[{i}]",limit-len(out))
            if len(out)>=limit:break
        return out[:limit]
    return [{"path":path,"original":a,"repeat":b}]

class Archive:
    def __init__(self,root):
        self.root=pathlib.Path(root); self.db=sqlite3.connect((self.root/"archive/experiments.sqlite").resolve().as_uri()+"?mode=ro",uri=True)
        self.state=json.loads((self.root/"native-result.json").read_text(encoding="utf-8-sig"))
        self.preview=json.loads((self.root/"approved-preview.json").read_text(encoding="utf-8-sig"))
        self.verified=0
    def artifact(self,id,name):
        row=self.db.execute("select body,sha256 from artifact where run_id=? and name=?",(id,name)).fetchone()
        if not row:raise ValueError(f"Missing artifact {id}/{name}")
        body,sha=row
        if hashlib.sha256(body.encode()).hexdigest()!=sha:raise ValueError(f"Bad artifact SHA {id}/{name}")
        self.verified+=1
        return json.loads(body)
    def workflow(self,id,step):
        row=self.db.execute("select body from agent_report where id=?",(id,)).fetchone()
        if not row:raise ValueError(f"Missing workflow {id}")
        stored=json.loads(row[0]); result=stored["result"]
        job=self.db.execute("select id,experiment_id,actual_passes,state from arc_job where campaign_id=?",(step["child"],)).fetchone()
        if not job or stored.get("arc_owner")!={"campaignId":step["child"],"jobId":job[0]} or job[1:]!=(step["experiment"],step["passes"],"COMPLETED") or result["validation"]!=step["experiment"]:
            raise ValueError("Workflow does not belong to the settled child job")
        return result

def comparison(a,b):
    return {"equal":a==b,"original_sha256":fingerprint(a),"repeat_sha256":fingerprint(b),"differences":diff_paths(a,b)}
def counts(x):
    return {k:len(x.get(k,[])) for k in ("rows","orders","position_commissions")}

def compare_backtest(old,new,aid,bid):
    a,b=[r.artifact(id,"ostester-report.json") for r,id in ((old,aid),(new,bid))]
    e,f=a["execution_export"],b["execution_export"]
    fields={"positions":(economic(a["positions"]),economic(b["positions"])),
           "orders_and_signal_proxy":(economic(e["orders"]),economic(f["orders"])),
           "fills":(economic(e["rows"]),economic(f["rows"])),
           "commissions":(economic(e["position_commissions"]),economic(f["position_commissions"])),
           "native_statistics":(a["statistics_full"],b["statistics_full"]),
           "native_data_and_execution_settings":({k:a[k] for k in ("data_set","tester_settings")},{k:b[k] for k in ("data_set","tester_settings")}),
           "robot_parameters_and_sources":([{k:v for k,v in x.items() if k!="name"} for x in a["robots"]],[{k:v for k,v in x.items() if k!="name"} for x in b["robots"]]),
           "robot_results":(economic(a["robot_results"]),economic(b["robot_results"])),
           "execution_links":(execution_links(e),execution_links(f)),
           "cash_flows":(a["cash_flows"],b["cash_flows"]),
           "candle_snapshots":(economic(e["candle_snapshots"]),economic(f["candle_snapshots"])),
           "native_execution_flags":({k:v for k,v in e.items() if k not in ("rows","orders","position_commissions","candle_snapshots")},{k:v for k,v in f.items() if k not in ("rows","orders","position_commissions","candle_snapshots")})}
    for name in ("independent-equity.json","robot-journal.json","terminal-reconciliation.json","market-observations.json"):
        fields[name]=(economic(old.artifact(aid,name)),economic(new.artifact(bid,name)))
    fields["pinned_dataset"]=(dataset_view(old.artifact(aid,"dataset.json")),dataset_view(new.artifact(bid,"dataset.json")))
    fields["tester_config"]=(economic(old.artifact(aid,"tester-config.json")),economic(new.artifact(bid,"tester-config.json")))
    result={k:comparison(x,y) for k,(x,y) in fields.items()}
    return {"original":aid,"repeat":bid,"original_events":counts(e),"repeat_events":counts(f),
            "nonempty_signal_labels":[sum(bool(x.get("signal_type_open")) for x in e["orders"]),sum(bool(x.get("signal_type_open")) for x in f["orders"])],
            "opaque_raw_export_equal":e==f,"raw_export_difference_sample":diff_paths(e,f,limit=4),"checks":result,"equal":all(v["equal"] for v in result.values())}

def optimizer_view(raw):
    phases=[]
    for phase in raw["fazes"]:
        rows=[]
        for item in phase["reports"]:
            clean={k:v for k,v in item.items() if k not in ("bot_num","bot_name")}
            rows.append(clean)
        key=lambda x: json.dumps([(p["name"],p.get("value")) for p in x["parameters"]],ensure_ascii=False,sort_keys=True)
        ordered=sorted(rows,key=key)
        if len({key(x) for x in ordered})!=len(ordered):raise ValueError("Duplicate optimizer parameter identity")
        phases.append({**{k:v for k,v in phase.items() if k!="reports"},"reports":ordered})
    return {**{k:v for k,v in raw.items() if k!="fazes"},"fazes":phases}

def validation_view(raw):
    return {"status":raw.get("status"),"verdict":raw.get("verdict"),"frozen":raw.get("frozen"),
            "scenarios":[{k:economic(v) for k,v in x.items() if k in ("name","status","metrics","equity","independent_equity","execution_coverage","return_on_start_capital_percent")} for x in raw["scenarios"]],
            "scenario_data":[dataset_view(x["data"]) for x in raw["scenarios"] if "data" in x],
            "other":{k:economic(v) for k,v in raw.items() if k in ("reasons","benchmarks","benchmark_status","comparison","folds","strategy","ticker","cost_stress","criteria")}}

def optimizer_config(raw):
    # Optimizer storage and bot paths are local run metadata; the dataset bounds,
    # profile parameters, phases, costs, filters, and full-grid semantics remain.
    result=economic(raw)
    for k in ("storage","data","bot"):
        if isinstance(result.get(k),dict):result[k]={a:b for a,b in result[k].items() if a not in ("folder_path","name","bot_id")}
    return result

def input_view(archive):
    spec=json.loads(json.dumps(archive.preview["manifest"]["spec"]))
    spec["config"]["budget"].pop("deadlineUtc",None)
    for entry in spec["datasets"]:
        for phase in ("discovery","development"):entry[phase].pop("path",None)
    return spec

def run(old,new,allow_self=False):
    if not allow_self and old.state["id"]==new.state["id"]:raise ValueError("Distinct native campaigns required; selfcheck is not a repeat")
    results=[]
    for x,y in zip(old.state["steps"],new.state["steps"]):
        a,b=x.get("result"),y.get("result")
        if not a or not b:break
        if not allow_self and (a["child"]==b["child"] or a["experiment"]==b["experiment"]):raise ValueError("Repeated job and archive identities must differ")
        wa,wb=old.workflow(a["workflowId"],a),new.workflow(b["workflowId"],b)
        av,bv=old.artifact(a["experiment"],"summary.json"),new.artifact(b["experiment"],"summary.json")
        cases=[("initial",wa["initial"],wb["initial"])]
        if [z["name"] for z in av["scenarios"]]!=[z["name"] for z in bv["scenarios"]]:raise ValueError("Different stress scenario sets")
        cases.extend((sa["name"],sa["run"],sb["run"]) for sa,sb in zip(av["scenarios"],bv["scenarios"]))
        backtests={name:compare_backtest(old,new,aid,bid) for name,aid,bid in cases}
        ao,bo=old.artifact(wa["calibration"],"osoptimizer-report.json"),new.artifact(wb["calibration"],"osoptimizer-report.json")
        opt=comparison(optimizer_view(ao),optimizer_view(bo))
        config= comparison(optimizer_config(old.artifact(wa["calibration"],"optimizer-config.json")),optimizer_config(new.artifact(wb["calibration"],"optimizer-config.json")))
        generated=comparison({k:wa["generated"][k] for k in ("id","class_name","source_sha256","model","axes")},{k:wb["generated"][k] for k in ("id","class_name","source_sha256","model","axes")})
        # Prior experiment identifiers differ; compare measured decisions and ordinal lineage separately.
        choice=comparison({k:a[k] for k in ("ticker","model","reason","index","diagnosis","passes","invocations")},{k:b[k] for k in ("ticker","model","reason","index","diagnosis","passes","invocations")})
        if results:
            if a["parent"]!=results[-1]["original_validation"] or b["parent"]!=results[-1]["repeat_validation"]:raise ValueError("Broken adaptive lineage")
        elif a["parent"] is not None or b["parent"] is not None:raise ValueError("Initial step cannot have parent")
        val=comparison(validation_view(av),validation_view(bv))
        results.append({"ticker":a["ticker"],"original_validation":a["experiment"],"repeat_validation":b["experiment"],"decision":choice,"optimizer":opt,"optimizer_parameters":config,"generated_identity":generated,"validation":val,"backtests":backtests,
        "equal":choice["equal"] and opt["equal"] and config["equal"] and generated["equal"] and val["equal"] and all(v["equal"] for v in backtests.values())})
    full=len(results)==len(old.state["steps"])==len(new.state["steps"])==3 and old.state["state"]==new.state["state"]=="COMPLETED"
    protocol=comparison(old.state["protocol"],new.state["protocol"])
    inputs=comparison(input_view(old),input_view(new))
    return {"classification":"DEVELOPMENT_REPRODUCIBILITY_ONLY","full_sequence_completed":full,"original_campaign":old.state["id"],"repeat_campaign":new.state["id"],"protocol":protocol,
            "frozen_inputs":inputs,"all_economic_artifacts_equal":full and protocol["equal"] and inputs["equal"] and all(r["equal"] for r in results),"indicator_callback_trace_available":False,"independent_trial":False,
            "checked_archive_artifacts":old.verified+new.verified,"iterations":results}

if __name__=="__main__":
    p=argparse.ArgumentParser();p.add_argument("original");p.add_argument("repeat");p.add_argument("output");p.add_argument("--selfcheck",action="store_true")
    a=p.parse_args();result=run(Archive(a.original),Archive(a.repeat),a.selfcheck);pathlib.Path(a.output).write_text(json.dumps(result,indent=2,ensure_ascii=False)+"\n",encoding="utf-8")
    print(json.dumps({k:v for k,v in result.items() if k!="iterations"}))
