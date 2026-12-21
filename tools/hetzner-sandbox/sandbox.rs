// Included only inside the pinned plugin's test module, next to its vendor simulator.
#[tokio::test]
async fn local_sandbox() {
    // All clients, including this probe, use the actual loopback gRPC service.
    let scenario = std::env::var("SANDBOX_SCENARIO").unwrap();
    let mut fixture = Fake::default();
    match scenario.as_str() {
        "empty" => {}
        "populated" => fixture.servers.push(server(19, ours())),
        "lost-create" => fixture.lose_server_create = true,
        _ => panic!("invalid scenario"),
    }
    let (mut client, fake, origin) = provider(fixture, FEATURES).await;
    assert!(origin.starts_with("http://127.0.0.1:"));
    let status = client
        .inspect(test::request(InspectRequest {}))
        .await
        .unwrap();
    assert!(status.into_inner().reachable);
    let catalog = client
        .list_profiles(test::request(CatalogRequest {}))
        .await
        .unwrap()
        .into_inner();
    assert_eq!(catalog.default_profile, "small");
    assert_eq!(catalog.profiles.len(), 2);
    let current = client.observe(vm("")).await.unwrap().into_inner();
    let expected = if scenario == "populated" {
        VmState::Running
    } else {
        VmState::Absent
    };
    assert_eq!(current.state, expected as i32);
    if std::env::var_os("SANDBOX_SMOKE").is_some() {
        assert_eq!(
            client.inspect(InspectRequest {}).await.unwrap_err().code(),
            Code::Unauthenticated
        );
        // The upstream public fixture key must not authorize our live loopback service.
        let mut old = Request::new(InspectRequest {});
        old.metadata_mut().insert(
            "authorization",
            format!("Bearer {RPC_TOKEN}").parse().unwrap(),
        );
        assert_eq!(
            client.inspect(old).await.unwrap_err().code(),
            Code::Unauthenticated
        );
        let created = client.ensure(vm("small")).await.unwrap().into_inner();
        assert_eq!(
            client.ensure(vm("small")).await.unwrap().into_inner(),
            created
        );
        assert_eq!(created.state, VmState::Running as i32);
        assert_eq!(client.observe(vm("")).await.unwrap().into_inner(), created);
        assert_eq!(writes(&fake).len(), usize::from(scenario != "populated"));
        let deleted = client.delete(vm("")).await.unwrap().into_inner();
        assert_eq!(deleted.state, VmState::Absent as i32);
        assert_eq!(
            client.observe(vm("")).await.unwrap().into_inner().state,
            VmState::Absent as i32
        );
        println!("sandbox smoke passed ({scenario})");
        return;
    }
    println!(
        "\n{}",
        json!({
            "origin": origin,
            "service": "spitzli.provider.vm.v1.VirtualMachines",
            "installationId": ID,
            "scenario": scenario
        })
    );
    // A disconnected dev host must not leave the simulated project running.
    if std::env::var_os("SANDBOX_BRIDGE").is_some() {
        std::thread::spawn(|| {
            let _ = std::io::copy(&mut std::io::stdin(), &mut std::io::sink());
            std::process::exit(0);
        });
    }
    crate::shutdown().await;
}
