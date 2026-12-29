"""Optional real Chromium smoke: pip install playwright; playwright install chromium.
Uses disposable local state; never targets a production server.
"""
import os, subprocess, tempfile, time, re, urllib.request, json
from playwright.sync_api import sync_playwright
with tempfile.TemporaryDirectory() as d:
    env={**os.environ,"DB_PATH":d+"/work.sqlite","FILES_PATH":d+"/files","HOST":"127.0.0.1","PORT":"31851","PUBLIC_ORIGIN":"http://127.0.0.1:31851","DEV_HTTP":"1"}
    base=env["PUBLIC_ORIGIN"]
    code=subprocess.check_output(["node","server/bootstrap.js","EcoSystem Test","Admin","admin@example.test"],env=env,text=True).strip().split()[-1]
    proc=subprocess.Popen(["node","server/index.js"],env=env,stdout=subprocess.DEVNULL)
    try:
        for _ in range(50):
            try:
                urllib.request.urlopen(base+"/api/health",timeout=1);break
            except OSError: time.sleep(.1)
        with sync_playwright() as p:
            browser=p.chromium.launch(executable_path=os.getenv("CHROMIUM_PATH") or None,args=["--no-sandbox"])
            a=browser.new_context();b=browser.new_context(viewport={"width":390,"height":844},is_mobile=True,has_touch=True)
            pa=a.new_page();pb=b.new_page();errors=[]
            for page in (pa,pb):page.on("pageerror",lambda e:errors.append(str(e)))
            def activate(page,code):
                page.goto(base);page.locator("#activation").wait_for(state="visible")
                page.locator('[name=code]').fill(code);page.get_by_role("button",name="Ativar").click();page.locator("#workspace").wait_for(state="visible")
            activate(pa,code)
            pa.locator("#settings").click();pa.locator('[name=name]').fill("Funcionário");pa.locator('[name=email]').fill("employee@example.test");pa.get_by_role("button",name="Cadastrar funcionário").click()
            code2=pa.locator(".code").first.inner_text().split()[-1];pa.locator("#close").click();activate(pb,code2)
            pb.locator("#contacts").click();pb.get_by_role("button",name="Conversar").click();pb.locator("#composer").wait_for(state="visible")
            pb.locator("#body").fill("Teste de mensagem real");pb.get_by_role("button",name="Enviar").click()
            pa.locator(".conversation").first.wait_for();pa.locator(".conversation").first.click();pa.get_by_text("Teste de mensagem real",exact=True).wait_for()
            pa.locator("#body").fill("Resposta de teste");pa.get_by_role("button",name="Enviar").click();pb.get_by_text("Resposta de teste",exact=True).wait_for()
            pb.reload();pb.locator("#workspace").wait_for(state="visible");assert not errors,errors
            browser.close()
            print("Chromium smoke PASS — desktop + mobile viewport, activation, DM, WS, persistent session; no page errors")
    finally:
        proc.terminate();proc.wait(timeout=5)
