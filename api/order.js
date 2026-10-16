
const SUPABASE_URL =
  process.env.SUPABASE_URL ||
  "https://rfitbmkizfmwfqqskwhy.supabase.co";

const SUPABASE_SERVICE_ROLE_KEY =
  process.env.SUPABASE_SERVICE_ROLE_KEY;

const SURE_API_KEY =
  process.env.SUREVERIFICATION_API_KEY ||
  process.env.SURE_VERIFICATION_API_KEY ||
  process.env.SURE_API_KEY;

const SURE_BASE_URL =
  "https://sureverifications.com/api/v1";

const VALID_SERVERS = new Set([
  "global-server-1",
  "global-server-2",
  "usa-server-1",
  "usa-server-2"
]);

const enc = value =>
  encodeURIComponent(String(value ?? "").trim());

const clean = value =>
  String(value ?? "").trim();

const num = value => {
  const result = Number(value);
  return Number.isFinite(result) ? result : 0;
};

const sameText = (a, b) =>
  clean(a).toLowerCase() === clean(b).toLowerCase();

function isUuid(value) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
    clean(value)
  );
}

async function requestJson(url, options = {}) {
  const response = await fetch(url, options);
  const text = await response.text();

  let data;
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = { message: text };
  }

  if (!response.ok) {
    const details = Array.isArray(data?.errors)
      ? data.errors.map(error =>
          typeof error === "string"
            ? error
            : error?.message || JSON.stringify(error)
        ).join("; ")
      : "";

    throw new Error(
      details ||
      data?.message ||
      data?.error ||
      `Request failed with HTTP ${response.status}.`
    );
  }

  return data;
}

async function supabase(path, options = {}) {
  if (!SUPABASE_SERVICE_ROLE_KEY) {
    throw new Error(
      "SUPABASE_SERVICE_ROLE_KEY is missing in Vercel."
    );
  }

  return requestJson(
    `${SUPABASE_URL}/rest/v1/${path}`,
    {
      ...options,
      headers: {
        apikey: SUPABASE_SERVICE_ROLE_KEY,
        Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
        Accept: "application/json",
        "Content-Type": "application/json",
        ...(options.headers || {})
      }
    }
  );
}

async function sureRequest(path, options = {}) {
  if (!SURE_API_KEY) {
    throw new Error(
      "SureVerification API key is missing in Vercel."
    );
  }

  return requestJson(
    `${SURE_BASE_URL}${path}`,
    {
      ...options,
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
        "x-api-key": SURE_API_KEY,
        ...(options.headers || {})
      }
    }
  );
}

async function getUser(token) {
  if (!token) {
    throw new Error("Authentication token is missing.");
  }

  const user = await requestJson(
    `${SUPABASE_URL}/auth/v1/user`,
    {
      headers: {
        apikey: SUPABASE_SERVICE_ROLE_KEY,
        Authorization: `Bearer ${token}`,
        Accept: "application/json"
      }
    }
  );

  if (!user?.id) {
    throw new Error("Unable to authenticate user.");
  }

  return user;
}

async function getConfiguredPrice({
  priceId,
  countryId,
  serviceName,
  serviceId,
  server
}) {
  const filters = [
    "is_active=eq.true",
    `country_id=eq.${enc(countryId)}`,
    `provider_server=eq.${enc(server)}`
  ];

  let rows = [];

  if (priceId && isUuid(priceId)) {
    rows = await supabase(
      `product_prices?id=eq.${enc(priceId)}` +
      `&${filters.join("&")}&select=*`
    );
  }

  if (!rows?.length && serviceName) {
    rows = await supabase(
      `product_prices?service_name=ilike.${enc(serviceName)}` +
      `&${filters.join("&")}&select=*&limit=2`
    );
  }

  if (!rows?.length && serviceId) {
    rows = await supabase(
      `product_prices?provider_service_id=eq.${enc(serviceId)}` +
      `&${filters.join("&")}&select=*&limit=2`
    );
  }

  if (!Array.isArray(rows) || rows.length === 0) {
    throw new Error(
      `No active selling price found for ${serviceName || serviceId || "service"} on ${server}, country ${countryId}.`
    );
  }

  if (rows.length > 1) {
    throw new Error(
      "Multiple matching price records found. Send the exact priceId from the selected service."
    );
  }

  const price = rows[0];

  if (!price.country_id || !price.service_name) {
    throw new Error(
      "The saved price is missing country_id or service_name."
    );
  }

  if (num(price.selling_price) <= 0) {
    throw new Error(
      "Selling price is not configured. Ask the administrator to set a price."
    );
  }

  return price;
}

async function getProviderServices(server, countryId) {
  const data = await sureRequest(
    `/${server}/services?country_id=${enc(countryId)}`
  );

  if (!Array.isArray(data?.services)) {
    throw new Error(
      `Invalid services response from ${server}.`
    );
  }

  return data.services;
}

async function resolveProviderService({
  server,
  countryId,
  serviceName,
  configuredServiceId
}) {
  const services = await getProviderServices(
    server,
    countryId
  );

  let match = null;

  // Prefer the configured provider ID when available.
  if (configuredServiceId) {
    match = services.find(service =>
      sameText(service?.id, configuredServiceId)
    );
  }

  // Only fall back to name if the ID was not found.
  if (!match && serviceName) {
    match = services.find(service =>
      sameText(service?.name, serviceName)
    );
  }

  if (!match?.id) {
    throw new Error(
      `Service "${serviceName || configuredServiceId}" was not found on ${server} for country ${countryId}.`
    );
  }

  return {
    id: String(match.id),
    name: match.name || serviceName || String(match.id)
  };
}

async function getProviderPrice({
  server,
  countryId,
  serviceId
}) {
  if (server === "global-server-2") {
    const data = await sureRequest(
      "/global-server-2/price"
    );

    const prices = Array.isArray(data?.prices)
      ? data.prices
      : [];

    const matches = prices.filter(item =>
      sameText(item?.service?.id, serviceId) &&
      num(item?.price) > 0 &&
      num(item?.stocks) > 0
    );

    if (!matches.length) {
      throw new Error(
        `No available price tier or stock for service ${serviceId} on Global Server 2.`
      );
    }

    // Select the cheapest available tier.
    matches.sort((a, b) => num(a.price) - num(b.price));

    const selected = matches[0];

    return {
      cost: num(selected.price),
      priceId: selected.id,
      stocks: num(selected.stocks)
    };
  }

  const data = await sureRequest(
    `/${server}/price?country_id=${enc(countryId)}` +
    `&service=${enc(serviceId)}`
  );

  const providerPrice = data?.price;

  if (!providerPrice || num(providerPrice.price) <= 0) {
    throw new Error(
      `Provider returned no valid price from ${server}.`
    );
  }

  if (
    providerPrice.service?.stocks != null &&
    num(providerPrice.service.stocks) <= 0
  ) {
    throw new Error(`No stock is available on ${server}.`);
  }

  return {
    cost: num(providerPrice.price),
    priceId: null,
    stocks: providerPrice.service?.stocks ?? null
  };
}

async function purchaseNumber({
  server,
  countryId,
  serviceId,
  priceId
}) {
  const params = new URLSearchParams({
    country_id: String(countryId),
    service: String(serviceId)
  });

  if (
    server === "global-server-2" &&
    priceId != null
  ) {
    params.set("id", String(priceId));
  }

  // All four purchase endpoints receive the required query parameters.
  return sureRequest(
    `/${server}/purchase?${params.toString()}`,
    { method: "POST" }
  );
}

function extractVerification(data) {
  const verification =
    data?.verification ||
    data?.data ||
    data;

  const phoneNumber =
    verification?.number ||
    verification?.phone_number ||
    verification?.phone;

  const orderId =
    verification?.request_id ??
    verification?.id;

  if (!phoneNumber || orderId == null) {
    throw new Error(
      "The provider response did not contain both a phone number and an order ID. Check the provider response before retrying."
    );
  }

  return {
    phoneNumber: String(phoneNumber),
    providerOrderId: String(orderId),
    status: verification?.status || "active"
  };
}

async function getWallet(userId) {
  const rows = await supabase(
    `wallets?user_id=eq.${enc(userId)}` +
    `&select=user_id,balance,created_at,updated_at&limit=1`
  );

  if (!Array.isArray(rows) || !rows[0]) {
    throw new Error("Wallet account was not found.");
  }

  return rows[0];
}

async function updateWallet(userId, balance) {
  const rows = await supabase(
    `wallets?user_id=eq.${enc(userId)}`,
    {
      method: "PATCH",
      headers: { Prefer: "return=representation" },
      body: JSON.stringify({ balance })
    }
  );

  if (!Array.isArray(rows) || !rows[0]) {
    throw new Error("Wallet balance could not be updated.");
  }

  return rows[0];
}

async function createWalletTransaction({
  userId,
  amount,
  balanceBefore,
  balanceAfter,
  description
}) {
  return supabase("wallet_transactions", {
    method: "POST",
    headers: { Prefer: "return=representation" },
    body: JSON.stringify({
      user_id: userId,
      type: "number_purchase",
      amount,
      balance_before: balanceBefore,
      balance_after: balanceAfter,
      reference_id: null,
      description
    })
  });
}

async function createOrder({
  userId,
  verification,
  price,
  providerCost,
  customerPrice,
  server
}) {
  const rows = await supabase("orders", {
    method: "POST",
    headers: { Prefer: "return=representation" },
    body: JSON.stringify({
      user_id: userId,
      provider_order_id: verification.providerOrderId,
      service_country_price_id:
        price.service_country_price_id || null,
      service_name: price.service_name,
      country_name: price.country_name || null,
      provider_cost: providerCost,
      customer_price: customerPrice,
      profit: customerPrice - providerCost,
      status: verification.status,
      phone_number: verification.phoneNumber
    })
  });

  return Array.isArray(rows) ? rows[0] || null : null;
}

export default async function handler(req, res) {
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return res.status(405).json({
      success: false,
      error: "Method not allowed."
    });
  }

  try {
    const authorization = req.headers.authorization || "";
    const token = authorization.startsWith("Bearer ")
      ? authorization.slice(7)
      : null;

    const user = await getUser(token);
    const body = req.body || {};

    const priceId =
      body.priceId || body.productPriceId || null;

    const countryId =
      body.countryId ?? body.country_id ?? null;

    const serviceId =
      body.serviceId ?? body.service_id ?? null;

    const serviceName =
      body.serviceName ?? body.service_name ?? null;

    const server = clean(
      body.providerServer ?? body.provider_server
    ).toLowerCase();

    if (!countryId || !clean(countryId)) {
      return res.status(400).json({
        success: false,
        error: "Country ID is required."
      });
    }

    if (!serviceId && !serviceName) {
      return res.status(400).json({
        success: false,
        error: "Service ID or service name is required."
      });
    }

    if (!VALID_SERVERS.has(server)) {
      return res.status(400).json({
        success: false,
        error: `Invalid provider server: ${server || "(missing)"}.`
      });
    }

    const price = await getConfiguredPrice({
      priceId,
      countryId,
      serviceName,
      serviceId,
      server
    });

    const providerCountryId = String(price.country_id);

    const providerService = await resolveProviderService({
      server,
      countryId: providerCountryId,
      serviceName: price.service_name || serviceName,
      configuredServiceId:
        price.provider_service_id || serviceId
    });

    const providerPrice = await getProviderPrice({
      server,
      countryId: providerCountryId,
      serviceId: providerService.id
    });

    const providerCost = num(providerPrice.cost);
    const customerPrice = num(price.selling_price);

    if (providerCost <= 0 || customerPrice <= 0) {
      throw new Error("Provider cost or selling price is invalid.");
    }

    const wallet = await getWallet(user.id);
    const balanceBefore = num(wallet.balance);

    if (balanceBefore < customerPrice) {
      return res.status(400).json({
        success: false,
        error: "Insufficient wallet balance.",
        balance: balanceBefore,
        required: customerPrice
      });
    }

    /*
     * Purchase first. Do not debit the wallet when the provider
     * rejects the request or fails to return a valid number.
     */
    const providerResponse = await purchaseNumber({
      server,
      countryId: providerCountryId,
      serviceId: providerService.id,
      priceId: providerPrice.priceId
    });

    const verification = extractVerification(providerResponse);

    /*
     * Re-read the wallet immediately before attempting the debit.
     * For production-grade concurrency protection, replace this
     * read/update sequence with a database RPC transaction that
     * atomically checks and deducts the balance.
     */
    const latestWallet = await getWallet(user.id);
    const latestBalance = num(latestWallet.balance);

    if (latestBalance < customerPrice) {
      console.error(
        "Number purchased but wallet balance changed before debit.",
        { userId: user.id, server, providerOrderId: verification.providerOrderId }
      );

      return res.status(409).json({
        success: false,
        error:
          "The provider issued a number, but your wallet balance changed before payment could be recorded. Contact support and provide the provider order ID.",
        providerOrderId: verification.providerOrderId,
        number: verification.phoneNumber
      });
    }

    const balanceAfter = latestBalance - customerPrice;

    await updateWallet(user.id, balanceAfter);

    try {
      await createWalletTransaction({
        userId: user.id,
        amount: customerPrice,
        balanceBefore: latestBalance,
        balanceAfter,
        description:
          `Number purchase - ${providerService.name} - ${price.country_name || providerCountryId} - ${server}`
      });

      await createOrder({
        userId: user.id,
        verification,
        price,
        providerCost,
        customerPrice,
        server
      });
    } catch (recordError) {
      /*
       * Do not silently refund or retry a provider purchase:
       * it has already succeeded. Log the order ID for reconciliation.
       */
      console.error("PURCHASE RECORDING ERROR:", {
        message: recordError?.message,
        userId: user.id,
        providerOrderId: verification.providerOrderId,
        server
      });

      return res.status(500).json({
        success: false,
        error:
          "The provider issued the number, but saving its records failed. Contact support before retrying.",
        providerOrderId: verification.providerOrderId,
        number: verification.phoneNumber
      });
    }

    return res.status(200).json({
      success: true,
      message: "Number purchased successfully.",
      verification: {
        request_id: verification.providerOrderId,
        number: verification.phoneNumber,
        service: providerService.name,
        provider_service_id: providerService.id,
        status: verification.status,
        provider_server: server
      },
      pricing: {
        provider_cost: providerCost,
        selling_price: customerPrice,
        profit: customerPrice - providerCost
      },
      wallet: {
        balance_before: latestBalance,
        amount: customerPrice,
        balance_after: balanceAfter
      }
    });
  } catch (error) {
    console.error("ORDER PURCHASE ERROR:", error);

    return res.status(500).json({
      success: false,
      error: error?.message || "Unable to purchase number."
    });
  }
}
