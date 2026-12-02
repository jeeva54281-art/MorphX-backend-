#include "flight-search.hpp"

#include <cassert>
#include <iostream>
#include <map>

using namespace morphx::flights;

int main() {
    const Json query = {{"origin", "del"}, {"destination", "blr"}, {"departureDate", "2099-12-16"}};
    const auto provider = parseJson(R"({
        "search_metadata": {"status": "Success", "google_flights_url": "https://www.google.com/travel/flights?hl=en"},
        "best_flights": [{
            "price": 10342, "total_duration": 180, "departure_token": "outbound-token",
            "flights": [{
                "departure_airport": {"id": "DEL", "name": "Delhi", "time": "2099-12-16 21:10"},
                "arrival_airport": {"id": "BLR", "name": "Bengaluru", "time": "2099-12-17 00:10"},
                "airline": "Air India Express", "flight_number": "IX 123"
            }],
            "carbon_emissions": {"this_flight": 131000, "difference_percent": -4}
        }],
        "price_insights": {"lowest_price": 8962, "price_level": "typical", "typical_price_range": [8000, 11000],
                           "price_history": [[1767225600, 9100]]}
    })");

    auto oneWay = query;
    oneWay["maxStops"] = 0;
    const auto reply = searchFlights(oneWay, "server-key", [&](const Parameters& params) {
        const std::map<std::string, std::string> expected{
            {"engine", "google_flights"}, {"api_key", "server-key"}, {"hl", "en"}, {"gl", "in"}, {"currency", "INR"},
            {"type", "2"}, {"departure_id", "DEL"}, {"arrival_id", "BLR"}, {"outbound_date", "2099-12-16"},
            {"adults", "1"}, {"travel_class", "1"}, {"deep_search", "true"}, {"stops", "1"}
        };
        const std::map<std::string, std::string> actual(params.begin(), params.end());
        assert(actual == expected);

        auto body = provider;
        auto cheaper = body.at("best_flights")[0];
        cheaper["price"] = 8962;
        body["other_flights"] = Json::array({cheaper, {{"flights", Json::array()}}});
        return HttpResponse{200, body.dump()};
    });
    const auto& result = reply.at("result");
    const auto& first = result.at("bestFlights").at(0);
    assert(result.at("leg") == "outbound");
    assert(result.at("source") == "google_flights");
    assert(result.at("query").at("currency") == "INR");
    assert(result.at("cheapestPrice") == 8962);
    assert(result.at("otherFlights").size() == 1);
    assert(first.at("price") == 10342);
    assert(first.at("stops") == 0);
    assert(first.at("arrival").at("localTime") == "2099-12-17T00:10");
    assert(first.at("emissions").at("kgCO2e") == 131);
    assert(first.at("emissions").at("differencePercent") == -4);
    assert(first.at("segments").at(0).at("flightNumber") == "IX 123");
    assert(result.at("priceInsights").at("level") == "typical");
    assert(result.at("priceInsights").at("history").at(0).at("date") == "2026-01-01");
    assert(result.at("googleFlightsUrl") == "https://www.google.com/travel/flights?hl=en");
    assert(reply.dump().find("server-key") == std::string::npos);

    auto roundTrip = query;
    roundTrip.update({{"returnDate", "2099-12-23"}, {"departureToken", "outbound-token"}, {"cabin", "Premium economy"}, {"travelers", 2}});
    const auto returnReply = searchFlights(roundTrip, "server-key", [](const Parameters& params) {
        const std::map<std::string, std::string> actual(params.begin(), params.end());
        assert(actual.at("type") == "1");
        assert(actual.at("return_date") == "2099-12-23");
        assert(actual.at("departure_token") == "outbound-token");
        assert(actual.at("travel_class") == "2");
        assert(actual.at("adults") == "2");
        return HttpResponse{200, R"({"search_metadata": {"status": "Success", "google_flights_url": "https://www.google.com.example.test/travel/flights"}})"};
    });
    const auto& returnResult = returnReply.at("result");
    assert(returnResult.at("leg") == "return");
    assert(returnResult.at("bestFlights").empty());
    assert(returnResult.at("otherFlights").empty());
    assert(returnResult.at("cheapestPrice").is_null());
    assert(returnResult.at("priceInsights").is_null());
    assert(returnResult.at("googleFlightsUrl").is_null());
    assert(!returnResult.at("query").contains("departureToken"));
    const auto emptyReply = searchFlights(query, "test", [](const Parameters&) {
        return HttpResponse{200, R"({"error": "Google hasn't returned any results for this query."})"};
    });
    assert(emptyReply.at("result").at("bestFlights").empty());

    int calls = 0;
    const auto quota = [&calls](const Parameters&) {
        ++calls;
        return HttpResponse{429, R"({"error": "private provider response"})"};
    };
    auto invalid = query;
    invalid["departureDate"] = "2099-02-29";
    assert(searchFlights(invalid, "test", quota).at("status") == 400);
    invalid = query;
    invalid["cabin"] = Json::array({"economy"});
    assert(searchFlights(invalid, "test", quota).at("status") == 400);
    invalid = query;
    invalid["departureToken"] = "token";
    assert(searchFlights(invalid, "test", quota).at("status") == 400);
    assert(searchFlights(query, "", quota).at("status") == 503);
    assert(calls == 0);
    const auto quotaError = searchFlights(query, "test", quota);
    assert(quotaError.at("status") == 503);
    assert(quotaError.at("error") == "The flight search service is currently unavailable.");
    assert(calls == 1);

    std::cout << "Passed C++ request, fare mapping, round-trip, and error tests.\n";
}
